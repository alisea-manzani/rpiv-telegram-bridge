/**
 * T034 — `AnswerRecord.answeredAt` capture (data-model.md, spec Key Entity
 * "Answer": the time of arrival): every resolution surface
 * (telegram_button / telegram_text / tui / expiry) stamps the bridge arrival
 * time (epoch ms) via the registry's injectable clock, paired with `via`.
 */

import { describe, it, expect } from "vitest";
import { AnswerService } from "../../src/answer.ts";
import { PendingQuestionRegistry } from "../../src/questions.ts";
import type { QuestionPresentation } from "../../src/presentation.ts";
import { ASK_USER_ANSWER_EVENT } from "@juicesharp/rpiv-ask-user-question/events";
import type { AskUserPromptQuestion } from "@juicesharp/rpiv-ask-user-question/events";

function question(header = "h"): AskUserPromptQuestion {
	return {
		question: "Which?",
		header,
		multiSelect: false,
		options: [{ label: "A", description: "a", hasPreview: false }],
	};
}

const SESSION = { kind: "session", note: "no run attribution" } as const;
const START = 1_700_000_000_000; // fixed epoch-ms seed — proves the injectable clock, not Date.now()

function makeHarness() {
	let clock = START;
	const registry = new PendingQuestionRegistry({ now: () => clock });
	const emissions: Array<{ channel: string; payload: unknown }> = [];
	const answer = new AnswerService({
		registry,
		emit: (channel, payload) => {
			emissions.push({ channel, payload });
		},
		presentation: { resolveEdit: async () => true } as unknown as QuestionPresentation,
		log: () => {},
	});
	return {
		registry,
		answer,
		emissions,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

describe("T034 — answeredAt capture per resolution surface", () => {
	it("telegram_button: optionTap stamps via + answeredAt from the registry clock", async () => {
		const { registry, answer } = makeHarness();
		registry.create("tc-1", [question()], SESSION);

		await answer.optionTap("tc-1", 0, 0);
		const q = registry.get("tc-1")!.questionsState[0]!;
		expect(q.answeredVia).toBe("telegram_button");
		expect(q.answeredAt).toBe(START);
	});

	it("telegram_text: textAnswer stamps the arrival time at message arrival", async () => {
		const { registry, answer, advance } = makeHarness();
		registry.create("tc-1", [question()], SESSION);
		advance(5_000); // typed answer arrives 5s later

		await answer.textAnswer("tc-1", 0, "free text");
		const q = registry.get("tc-1")!.questionsState[0]!;
		expect(q.answeredVia).toBe("telegram_text");
		expect(q.answeredAt).toBe(START + 5_000);
	});

	it("tui: an ok:true verdict observed without a bridge emit stamps via 'tui' + answeredAt", async () => {
		const { registry, answer, advance } = makeHarness();
		registry.create("tc-1", [question()], SESSION);
		advance(1_234);

		await answer.handleAnswerResult({ ok: true, toolCallId: "tc-1" });
		const q = registry.get("tc-1")!.questionsState[0]!;
		expect(q.state).toBe("resolved");
		expect(q.answeredVia).toBe("tui");
		expect(q.answeredAt).toBe(START + 1_234);
	});

	it("tui verdict never overwrites an earlier telegram capture (first resolution stands)", async () => {
		const { registry, answer, advance } = makeHarness();
		registry.create("tc-1", [question()], SESSION);

		await answer.optionTap("tc-1", 0, 0); // telegram_button at START
		advance(9_000);
		await answer.handleAnswerResult({ ok: true, toolCallId: "tc-1" }); // upstream verdict later
		const q = registry.get("tc-1")!.questionsState[0]!;
		expect(q.answeredVia).toBe("telegram_button");
		expect(q.answeredAt).toBe(START); // arrival of the capture, not the verdict
	});

	it("tui: blocked{active:false} discriminator stamps unanswered questions via 'tui'", async () => {
		const { registry, answer, advance } = makeHarness();
		const record = registry.create("tc-1", [question()], SESSION);
		record.sawVerdictOk = true; // ok verdict observed earlier (T024 discriminator)
		advance(777);

		await answer.handleBlocked({ active: false, toolCallId: "tc-1" });
		const q = record.questionsState[0]!;
		expect(q.state).toBe("resolved");
		expect(q.answeredVia).toBe("tui");
		expect(q.answeredAt).toBe(START + 777);
	});

	it("expiry: handleExpiry stamps via 'expiry' + answeredAt on every still-open question", async () => {
		const { registry, answer, emissions, advance } = makeHarness();
		const record = registry.create("tc-1", [question("h1"), question("h2")], SESSION);
		advance(42_000);

		await answer.handleExpiry(record);
		expect(cancelEmitted(emissions)).toBe(true);
		for (const q of record.questionsState) {
			expect(q.state).toBe("expired");
			expect(q.answeredVia).toBe("expiry");
			expect(q.answeredAt).toBe(START + 42_000);
		}
	});
});

function cancelEmitted(emissions: Array<{ channel: string; payload: unknown }>): boolean {
	return emissions.some(
		(e) => e.channel === ASK_USER_ANSWER_EVENT && (e.payload as { cancel?: boolean }).cancel === true,
	);
}