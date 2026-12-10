import type { EventInput } from "../events/model.ts";
import { icsAdapter } from "./ics.ts";
import type { Adapter } from "./types.ts";
import { applyRoomVenue } from "./types.ts";

/**
 * The iCal address of a Springshare LibCal calendar. Takes the calendar page
 * (https://name.libcal.com/calendar?cid=21750) or the subscribe link itself.
 */
export function libcalIcalUrl(url: string): string {
  const u = new URL(url);
  if (u.pathname.endsWith("/ical_subscribe.php")) return u.toString();
  const cid = u.searchParams.get("cid") ?? u.searchParams.get("cal");
  if (!cid || !/^\d+$/.test(cid)) {
    throw new Error(`LibCal url needs the calendar number, like ${u.origin}/calendar?cid=12345`);
  }
  return `${u.origin}/ical_subscribe.php?src=p&cid=${cid}`;
}

/**
 * Springshare LibCal, used by many public and college libraries. Reads the calendar's public iCal
 * feed (the same one its "Subscribe" button gives), so repeats and times come straight from it.
 */
export const libcalAdapter: Adapter = async (ctx) => {
  const source = { ...ctx.source, url: libcalIcalUrl(ctx.source.url), month_params: false };
  const output = await icsAdapter({ ...ctx, source });
  return {
    ...output,
    events: output.events.map((e) => applyRoomVenue(e as EventInput, ctx.source)),
  };
};
