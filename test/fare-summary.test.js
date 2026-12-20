import test from "node:test";
import assert from "node:assert/strict";
import { fareSummary } from "../public/js/fare-summary.js";
import { buildSpokenReply } from "../lib/voice-session.js";
for (const language of ["en", "hi", "mr"]) {
  test("App comparison matches the spoken amount in " + language, () => {
    const s = {
      vehicleCategory: "cab",
      upfrontAppFare: 120,
      amountDemanded: 150,
    };
    const result = fareSummary(s, language);
    assert.equal(result.delta, 30);
    const speech = buildSpokenReply({
      language,
      mode: "cab",
      journeyState: s,
      assistResult: {
        evaluation: {
          tariffFare: 120,
          asked: 150,
          overFairLimit: 18,
          fairLimit: 132,
        },
      },
    });
    assert.equal(speech, result.spoken);
    assert.match(speech, /₹30/);
    assert.doesNotMatch(speech, /₹18/);
  });
}
test("Meter and receipted charges are distinct from estimate", () => {
  assert.equal(
    fareSummary({
      meterReading: 105,
      amountDemanded: 160,
      expectedFareResult: { expectedFare: 104 },
    }).delta,
    55,
  );
  assert.equal(
    fareSummary({
      vehicleCategory: "cab",
      upfrontAppFare: 120,
      amountDemanded: 150,
      additionalCharges: 20,
    }).delta,
    10,
  );
});
