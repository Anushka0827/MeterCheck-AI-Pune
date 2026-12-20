// Amounts are compared against the actual display. A route estimate is a fallback.
export function fareSummary(s, lang = "en") {
  const choose = (en, hi, mr) => ({ en, hi, mr })[lang] || en;
  const cab = s.vehicleCategory === "cab",
    meter = !cab && Number(s.meterReading) > 0;
  const extra = cab ? Number(s.additionalCharges || 0) : 0;
  const base = cab
    ? s.upfrontAppFare
    : meter
      ? s.meterReading
      : s.expectedFareResult?.expectedFare;
  const asked = s.amountDemanded;
  if (!(base > 0) || asked == null || !Number.isFinite(Number(asked)))
    return null;
  const reference = Math.round((Number(base) + extra) * 100) / 100;
  const delta = Math.round((Number(asked) - reference) * 100) / 100;
  const amount = "₹" + Math.abs(delta);
  const label = cab
    ? choose("App fare", "ऐप का किराया", "ॲपवरील भाडे")
    : meter
      ? choose("Meter", "मीटर", "मीटर")
      : choose("Estimate", "अनुमान", "अंदाज");
  const badge =
    delta > 0
      ? choose(amount + " extra", amount + " ज़्यादा", amount + " जास्त")
      : delta < 0
        ? choose(amount + " less", amount + " कम", amount + " कमी")
        : choose("Amounts match", "दोनों रकम बराबर हैं", "दोन्ही रकमा सारख्याच आहेत");
  const comparison =
    label +
    " ₹" +
    base +
    (extra
      ? " + ₹" +
        extra +
        " " +
        choose("in receipts", "रसीद के अनुसार", "पावतीनुसार")
      : "");
  const summary = choose(
    comparison + ". The driver asked for ₹" + asked + ".",
    comparison + "। ड्राइवर ने ₹" + asked + " माँगे।",
    comparison + ". चालकाने ₹" + asked + " मागितले.",
  );
  const next =
    delta > 0
      ? cab
        ? choose(
            "Check the final bill in the app. If the extra charge is missing, contact app support.",
            "ऐप में आखिरी बिल देखें। अगर उसमें अतिरिक्त रकम नहीं है, तो ऐप से मदद लें।",
            "ॲपमधील अंतिम बिल पाहा. त्यात जास्तीची रक्कम नसेल तर ॲपमधून मदत घ्या.",
          )
        : choose(
            "Ask what the extra charge is for and request a receipt.",
            "पूछें कि ज़्यादा पैसे क्यों माँगे हैं और रसीद लें।",
            "जास्त पैसे कशासाठी मागितले ते विचारा आणि पावती घ्या.",
          )
      : choose(
          "Check the final bill and keep the receipt.",
          "बिल जाँचें और रसीद रखें।",
          "बिल तपासा आणि पावती ठेवा.",
        );
  const spoken =
    summary +
    " " +
    (delta === 0
      ? badge
      : choose(
          "That is " + badge,
          "यह " + badge + " है",
          "हे " + badge + " आहेत",
        )) +
    (lang === "hi" ? "। " : ". ") +
    next;
  return { summary, badge, next, spoken, delta, reference, label };
}
