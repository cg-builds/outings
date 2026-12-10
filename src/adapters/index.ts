import type { AdapterName } from "../config/schema.ts";
import { dutchessAdapter } from "./dutchess.ts";
import { engagedPatronsAdapter } from "./engaged-patrons.ts";
import { eventbriteAdapter } from "./eventbrite.ts";
import { icsAdapter } from "./ics.ts";
import { assabetAdapter, jsonLdAdapter } from "./jsonld.ts";
import { libcalAdapter } from "./libcal.ts";
import { libraryMarketAdapter } from "./librarymarket.ts";
import { llmPageAdapter } from "./llm-page.ts";
import { newsletterAdapter } from "./newsletter.ts";
import { npsAdapter } from "./nps.ts";
import { nysParksAdapter } from "./nys-parks.ts";
import { squarespaceAdapter } from "./squarespace.ts";
import { tecRestAdapter } from "./tec-rest.ts";
import type { Adapter } from "./types.ts";

export const adapters: Record<AdapterName, Adapter> = {
  ics: icsAdapter,
  "tec-rest": tecRestAdapter,
  dutchess: dutchessAdapter,
  "llm-page": llmPageAdapter,
  newsletter: newsletterAdapter(),
  jsonld: jsonLdAdapter,
  assabet: assabetAdapter,
  libcal: libcalAdapter,
  "engaged-patrons": engagedPatronsAdapter,
  librarymarket: libraryMarketAdapter,
  squarespace: squarespaceAdapter,
  "nys-parks": nysParksAdapter,
  nps: npsAdapter,
  eventbrite: eventbriteAdapter,
};
