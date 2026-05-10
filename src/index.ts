/**
 * Worker bindings.
 *
 * This API currently relies only on request metadata, so no bindings are
 * required yet.
 */
export interface Env {
  // No bindings currently needed.
}

export default {
  /**
   * Returns timezone and upcoming offset-change metadata for supported devices.
   *
   * Requests are accepted only from SmartClock user agents that include a
   * version number, for example `SmartClock/1.2.3`.
   */
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // 1. Enforce User-Agent Check
    const userAgent = request.headers.get("User-Agent") || "";
    const smartClockPattern = /SmartClock\/[\d.]+/;
    if (!smartClockPattern.test(userAgent)) {
      return new Response(JSON.stringify({ error: "Forbidden: Invalid Device" }), {
        status: 403,
        headers: { "content-type": "application/json" }
      });
    }

    // 2. Get timezone from Cloudflare's Edge metadata
    // Cast to string and provide a fallback in case it's run in local dev without cf data
    const timezone = (request.cf?.timezone as string) || "UTC";

    // 3. Get current UTC offset
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "shortOffset"
    });
    const parts = formatter.formatToParts(now);
    const utcOffset = parts.find(p => p.type === 'timeZoneName')?.value || "+00:00";

    // 4. Calculate Next DST Change
    let nextChange = "N/A";
    let nextChangeTimeUTC = "N/A";

    // Reuse a formatter for offset lookups during the transition search.
    const longOffsetFormatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset"
    });

    /**
     * Converts an offset label such as `GMT-5` or `GMT+05:30` to signed minutes.
     */
    const parseOffsetMinutes = (value: string): number => {
      if (value === "GMT") {
        return 0;
      }

      const match = value.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/);
      if (!match) {
        return 0;
      }

      const [, sign, hours, minutes = "00"] = match;
      const totalMinutes = parseInt(hours, 10) * 60 + parseInt(minutes, 10);
      return sign === "+" ? totalMinutes : -totalMinutes;
    };

    /**
     * Reads the timezone offset, in minutes from UTC, for an exact UTC instant.
     */
    const getOffsetMinutes = (date: Date): number => {
      const offsetValue = longOffsetFormatter
        .formatToParts(date)
        .find(part => part.type === "timeZoneName")?.value || "GMT";

      return parseOffsetMinutes(offsetValue);
    };

    const initialOffsetMinutes = getOffsetMinutes(now);
    const rawOffset = initialOffsetMinutes * 60;
    const currentYear = now.getUTCFullYear();

    // Compare January and July to determine whether this zone observes DST.
    const januaryOffsetMinutes = getOffsetMinutes(new Date(Date.UTC(currentYear, 0, 1, 12, 0, 0)));
    const julyOffsetMinutes = getOffsetMinutes(new Date(Date.UTC(currentYear, 6, 1, 12, 0, 0)));
    const observesDst = januaryOffsetMinutes !== julyOffsetMinutes;
    const standardOffsetMinutes = Math.min(januaryOffsetMinutes, julyOffsetMinutes);
    const dst = observesDst && initialOffsetMinutes !== standardOffsetMinutes;

    const oneYearFromNow = new Date(now.getTime());
    oneYearFromNow.setUTCFullYear(oneYearFromNow.getUTCFullYear() + 1);

    // First bracket the next change using coarse weekly probes.
    let bracketStart = new Date(now.getTime());
    let bracketEnd: Date | null = null;
    let previousOffsetMinutes = initialOffsetMinutes;

    for (let dayOffset = 7; dayOffset <= 371; dayOffset += 7) {
      const probeDate = new Date(now.getTime() + dayOffset * 24 * 60 * 60 * 1000);
      if (probeDate > oneYearFromNow) {
        probeDate.setTime(oneYearFromNow.getTime());
      }

      const probeOffsetMinutes = getOffsetMinutes(probeDate);
      if (probeOffsetMinutes !== previousOffsetMinutes) {
        bracketEnd = probeDate;
        break;
      }

      bracketStart = probeDate;
      previousOffsetMinutes = probeOffsetMinutes;

      if (probeDate.getTime() === oneYearFromNow.getTime()) {
        break;
      }
    }

    if (bracketEnd) {
      // Once a transition window is found, binary search to the first UTC minute
      // where the offset differs from the earlier side of the bracket.
      let lowMinute = Math.floor(bracketStart.getTime() / 60000);
      let highMinute = Math.ceil(bracketEnd.getTime() / 60000);
      const lowOffsetMinutes = getOffsetMinutes(new Date(lowMinute * 60000));

      while (highMinute - lowMinute > 1) {
        const midMinute = Math.floor((lowMinute + highMinute) / 2);
        const midOffsetMinutes = getOffsetMinutes(new Date(midMinute * 60000));

        if (midOffsetMinutes === lowOffsetMinutes) {
          lowMinute = midMinute;
        } else {
          highMinute = midMinute;
        }
      }

      const transitionDate = new Date(highMinute * 60000);
      nextChangeTimeUTC = transitionDate.toISOString();
      // Keep the date field in UTC so it matches the timestamp field exactly.
      nextChange = nextChangeTimeUTC.split("T")[0];
    }

    // 5. Return the JSON payload
    return new Response(JSON.stringify({
      timezone: timezone,
      utc_offset: utcOffset,
      raw_offset: rawOffset,
      dst: dst,
      next_change: nextChange,
      next_change_time_utc: nextChangeTimeUTC,
      ip: request.headers.get("cf-connecting-ip") || "unknown"
    }), { 
      status: 200,
      headers: { "content-type": "application/json" } 
    });
  }
};