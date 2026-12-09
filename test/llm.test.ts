import { describe, expect, it } from "vitest";
import { applyFixes, registrationFromText, townFromAddress } from "../src/llm/evalset.ts";
import { judge, pickMatch, score, shortenedTitle, tokenF1 } from "../src/llm/evaluate.ts";
import {
  dateGrounded,
  type ExtractedEvent,
  enforceGrounding,
  extractEvents,
  extractFromImage,
  grounded,
} from "../src/llm/extract.ts";
import type { ChatOptions, ChatResult, LlmClient } from "../src/llm/ollama.ts";

const SOURCE = `Snow Globe Workshop
Saturday, Dec 26th, 2026
10:30 am - 11:30 am
Cost: Members $3; non-members $5 with museum admission.
Address: Mid-Hudson Discovery Museum 75 North Water Street
Poughkeepsie, NY 12601
For ages 5 and up. Registration required.`;

function event(over: Partial<ExtractedEvent> = {}): ExtractedEvent {
  return {
    title: "Snow Globe Workshop",
    date: "2026-12-26",
    start_time: "10:30",
    end_time: "11:30",
    venue_name: "Mid-Hudson Discovery Museum",
    address: "75 North Water Street, Poughkeepsie, NY 12601",
    town: "Poughkeepsie",
    cost_text: "Members $3; non-members $5 with museum admission.",
    age_text: "ages 5 and up",
    registration: "required",
    ...over,
  };
}

class FakeClient implements LlmClient {
  calls: ChatOptions[] = [];
  private readonly reply: string;
  constructor(reply: string) {
    this.reply = reply;
  }
  async chat(options: ChatOptions): Promise<ChatResult> {
    this.calls.push(options);
    return { content: this.reply, evalMs: 5, promptTokens: 100, outputTokens: 50 };
  }
}

describe("grounding", () => {
  it("accepts text copied from the source, despite punctuation and line breaks", () => {
    expect(grounded("75 North Water Street, Poughkeepsie, NY 12601", SOURCE)).toBe(true);
    expect(grounded("Ages 5 and up", SOURCE)).toBe(true);
  });

  it("rejects text the source never says", () => {
    expect(grounded("Free for toddlers", SOURCE)).toBe(false);
    expect(grounded("Rhinebeck", SOURCE)).toBe(false);
  });

  it("checks dates against the written day and month", () => {
    expect(dateGrounded("2026-12-26", SOURCE)).toBe(true);
    expect(dateGrounded("2026-12-27", SOURCE)).toBe(false);
    expect(dateGrounded("2026-11-26", SOURCE)).toBe(false);
  });

  it("clears invented fields and keeps the rest", () => {
    const r = enforceGrounding(
      event({ age_text: "toddlers welcome", town: "Beacon", start_time: "25:00" }),
      SOURCE,
    );
    expect(r.event.age_text).toBeNull();
    expect(r.event.town).toBeNull();
    expect(r.event.start_time).toBeNull();
    expect(r.event.cost_text).toBe("Members $3; non-members $5 with museum admission.");
    expect(r.dropped.sort()).toEqual(["age_text", "start_time", "town"]);
  });
});

describe("extractEvents", () => {
  it("sends the schema and today's date, and drops events whose title isn't in the text", async () => {
    const client = new FakeClient(
      JSON.stringify({ events: [event(), event({ title: "Totally Made Up Gala" })] }),
    );
    const r = await extractEvents(client, SOURCE, { model: "m", today: "2026-12-01" });
    expect(r.error).toBeNull();
    expect(r.events.map((e) => e.title)).toEqual(["Snow Globe Workshop"]);
    expect(client.calls[0]?.schema).toBeDefined();
    expect(client.calls[0]?.messages[0]?.content).toContain("2026-12-01");
  });

  it("reports an answer that doesn't fit the schema instead of guessing", async () => {
    const r = await extractEvents(new FakeClient('{"events":[{"title":5}]}'), SOURCE, {
      model: "m",
      today: "2026-12-01",
    });
    expect(r.events).toEqual([]);
    expect(r.error).toMatch(/schema/);
  });

  it("reports broken JSON", async () => {
    const r = await extractEvents(new FakeClient("not json"), SOURCE, { model: "m", today: "x" });
    expect(r.error).not.toBeNull();
  });
});

describe("eval scoring", () => {
  it("judges fields", () => {
    expect(judge("age_text", null, null)).toBe("right");
    expect(judge("age_text", "toddlers", null)).toBe("invented");
    expect(judge("cost_text", null, "$5")).toBe("missed");
    expect(judge("date", "2026-12-27", "2026-12-26")).toBe("wrong");
    expect(
      judge(
        "address",
        "75 North Water St, Poughkeepsie, NY 12601",
        "75 North Water Street, Poughkeepsie, NY 12601",
      ),
    ).toBe("right");
  });

  it("accepts a title with the venue tail dropped", () => {
    expect(
      shortenedTitle(
        "Gingerbread Person Decorating Workshop",
        "Gingerbread Person Decorating Workshop at the Museum",
      ),
    ).toBe(true);
    expect(shortenedTitle("Workshop", "Workshop at the Museum")).toBe(false);
    expect(judge("title", "Snow Globe", "Snow Globe Workshop at the Museum")).toBe("wrong");
  });

  it("computes word overlap", () => {
    expect(tokenF1("a b c", "a b c")).toBe(1);
    expect(tokenF1("a b", "c d")).toBe(0);
  });

  it("picks the predicted event matching the gold title and date", () => {
    const gold = event();
    const other = event({ date: "2026-12-28" });
    expect(pickMatch([other, gold], gold)).toBe(gold);
  });

  it("scores raw and grounded runs, counting invented values", () => {
    const items = [
      {
        id: "a",
        kind: "page" as const,
        source_url: null,
        text: SOURCE,
        gold: event({ age_text: null }),
      },
    ];
    const runs = [
      { id: "a", model: "m", ms: 10, error: null, events: [event({ age_text: "toddlers only" })] },
    ];
    const raw = score(items, runs, "raw");
    const g = score(items, runs, "grounded");
    expect(raw.invented).toBe(1);
    expect(g.invented).toBe(0);
    expect(g.overall).toBe(1);
  });
});

describe("eval set helpers", () => {
  it("reads registration only when the text says it", () => {
    expect(registrationFromText("Registration required.")).toBe("required");
    expect(registrationFromText("Parking and admission are free; no tickets are required!")).toBe(
      "none",
    );
    expect(registrationFromText("Registration is recommended")).toBe("recommended");
    expect(registrationFromText("Come have fun")).toBeNull();
    expect(registrationFromText("CLICK HERE to complete the required registration.")).toBe(
      "required",
    );
    expect(registrationFromText("Registration by Dec. 18")).toBe("required");
    expect(registrationFromText("Space is limited, so it's best to preregister.")).toBe(
      "recommended",
    );
    expect(registrationFromText("CLICK HERE to register.")).toBeNull();
  });

  it("finds the town in an address", () => {
    expect(townFromAddress("2 Main St Hyde Park New York 12538")).toBe("Hyde Park");
    expect(townFromAddress("165 College Avenue, Poughkeepsie, NY 12603")).toBe("Poughkeepsie");
    expect(townFromAddress(null)).toBeNull();
  });

  it("applies hand fixes by exact title", () => {
    const items = [{ id: "a", kind: "blurb" as const, source_url: null, text: "", gold: event() }];
    expect(
      applyFixes(items, [{ title: "Snow Globe Workshop", field: "age_text", value: null }]),
    ).toBe(1);
    expect(items[0]?.gold.age_text).toBeNull();
  });
});

describe("flyer images", () => {
  it("transcribes first, then grounds the extraction against the transcript", async () => {
    const calls: ChatOptions[] = [];
    const transcript = "WINTER STORY HOUR\nSaturday, Dec 12th 2026, 10:30 am\nFree! Ages 3 and up";
    const client: LlmClient = {
      async chat(options) {
        calls.push(options);
        const content =
          calls.length === 1
            ? transcript
            : JSON.stringify({
                events: [
                  event({
                    title: "WINTER STORY HOUR",
                    date: "2026-12-12",
                    end_time: null,
                    venue_name: "Grand Library",
                    address: null,
                    town: null,
                    cost_text: "Free!",
                    age_text: "Ages 3 and up",
                    registration: null,
                  }),
                ],
              });
        return { content, evalMs: 1, promptTokens: 1, outputTokens: 1 };
      },
    };
    const r = await extractFromImage(client, "aW1n", {
      model: "text",
      visionModel: "eyes",
      today: "2026-12-01",
    });
    expect(calls[0]?.model).toBe("eyes");
    expect(calls[0]?.messages[0]?.images).toEqual(["aW1n"]);
    expect(calls[1]?.messages[1]?.content).toBe(transcript);
    expect(r.transcript).toBe(transcript);
    expect(r.events[0]?.cost_text).toBe("Free!");
    // "Grand Library" is not on the flyer, so it is cleared.
    expect(r.events[0]?.venue_name).toBeNull();
    expect(r.dropped).toContain("venue_name");
  });

  it("reports an empty transcript instead of extracting nothing silently", async () => {
    const client: LlmClient = {
      chat: async () => ({ content: "  ", evalMs: 1, promptTokens: 1, outputTokens: 1 }),
    };
    const r = await extractFromImage(client, "x", {
      model: "t",
      visionModel: "v",
      today: "2026-12-01",
    });
    expect(r.error).toMatch(/no text/);
  });
});
