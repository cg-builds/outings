import type { AdapterName } from "../config/schema.ts";
import { dutchessAdapter } from "./dutchess.ts";
import { icsAdapter } from "./ics.ts";
import { llmPageAdapter } from "./llm-page.ts";
import { newsletterAdapter } from "./newsletter.ts";
import { tecRestAdapter } from "./tec-rest.ts";
import type { Adapter } from "./types.ts";

export const adapters: Record<AdapterName, Adapter> = {
  ics: icsAdapter,
  "tec-rest": tecRestAdapter,
  dutchess: dutchessAdapter,
  "llm-page": llmPageAdapter,
  newsletter: newsletterAdapter(),
};
