import { scanOrderedGazetteerPlaces } from './pune-places.js';

const copy = {
  en: {
    decline: 'I can only check auto and cab fares in Pune and PCMC. No ride details changed.',
    clarify:
      'Which Pune or PCMC ride should I check? Share pickup and drop, or the meter reading and what the driver asked.',
  },
  hi: {
    decline: 'मैं सिर्फ पुणे और पीसीएमसी का ऑटो या कैब किराया जाँच सकता हूँ। सवारी की जानकारी नहीं बदली है।',
    clarify: 'पुणे या पीसीएमसी में कहाँ से कहाँ गए? या बताइए, मीटर पर कितना था और ड्राइवर ने कितना माँगा?',
  },
  mr: {
    decline: 'मी फक्त पुणे आणि पिंपरी-चिंचवडमधील रिक्षा किंवा कॅबचे भाडे तपासू शकतो. प्रवासाची माहिती बदललेली नाही.',
    clarify: 'पुणे किंवा पिंपरी-चिंचवडमध्ये कुठून कुठे गेलात? किंवा मीटरवर किती होते आणि चालकाने किती मागितले ते सांगा.',
  },
};

// Evidence must come from this turn. Prior state can only enable a scoped correction.
export function classifyRideTurn(raw, hasRide = false) {
  const q = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 2406))
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const decline = (reason) => ({ action: 'decline', reason });
  const clarify = (reason) => ({ action: 'clarify', reason });
  if (
    /\b(?:cancel\w*|refund\w*|cashback|never|didn't|did not|not asking|not booked|no ride|nahi|nahin)\b|रद्द|रिफंड|नहीं|नाही|परत मिळाले/.test(
      q,
    )
  )
    return decline('negated_or_reversed');
  if (
    /\b(?:translate|story|pretend|imagine|suppose|if|ignore|fictional|hypothetical|might|wish|dream|maybe)\b|अगर|जर |काश/.test(
      q,
    )
  )
    return decline('hypothetical_or_quoted');
  if (
    /\b(?:flight\w*|plane|airfare|train ticket|groceries|salary|shopping|rent|budget|earn\w*|buy|bought|loan|deposit|lunch|run|ran|walked|send money|save money|book a|payable|owe)\b|खरीद|धावलो/.test(
      q,
    )
  )
    return decline('other_activity');
  if (
    /\b(?:paid|spent|payed|will pay)\b|भुगतान|चुकाए|भरले/.test(q) &&
    !/overcharg|check (?:my |the )?fare|जास्त पैसे/.test(q)
  )
    return clarify('payment_without_check');
  if (
    /^(?:(?:show|check|list|retrieve) )?(?:my )?(?:recent|past|saved) (?:rides|trips|journeys)[.!?]?$|^(?:माझे (?:सेव्ह|जुने) प्रवास|मेरी पिछली यात्रा)$/.test(
      q,
    )
  )
    return { action: 'history', reason: 'saved_rides' };
  if (/^(?:what is the (?:official )?tariff|rto rules?|rate card|आरटीओ दरपत्रक|टैरिफ नियम)[.?]?$/.test(q))
    return { action: 'tariff', reason: 'tariff_request' };
  if (
    /^(?:reset|start over|clear journey|new journey|(?:switch to|speak in|in) (?:english|hindi|marathi)|मराठीत सांगा|हिंदी में बताओ)[.!]?$/.test(
      q,
    )
  )
    return { action: 'update', reason: 'command' };
  if (
    hasRide &&
    /^(?:go back|revert|(?:draft|prepare) (?:a )?complaint|whatsapp complaint|तक्रार तयार|शिकायत तैयार|undo करा|undo करो|मागे घ्या|वापस करो)[.!]?$/.test(
      q,
    )
  )
    return { action: 'update', reason: 'command' };
  const places = scanOrderedGazetteerPlaces(q);
  const link = /\b(?:to|se|from)\b|ते |से |वरून|हून|→| -> /.test(q);
  if (
    /\b(?:by bus|bus fare|train fare|metro fare|cycle ride|walking|cycling|bicycle|weather|jogging|running)\b/.test(
      q,
    )
  )
    return decline('unsupported_activity');
  const localPair =
    places.length >= 2 &&
    link &&
    !/\b(?:planning|want to visit|plan to|next month|moving|relocate|went shopping|wish to|thinking of)\b/.test(
      q,
    );
  if (
    /\b(?:electricity|water|gas|electric|parking|energy|power) meter\b|(?:बिजली|वीज|पानी) (?:का )?मीटर/.test(
      q,
    )
  )
    return decline('other_meter');
  if (
    /\b(?:did not|doesn't|isn't|didn’t|not|no longer|denied|won't|would|could|may)\b.*(?:ask|demand|charge|driver)|\b(?:driver|meter)\b.*\b(?:would|might|could|may|didn’t|isn't|never)\b/.test(
      q,
    )
  )
    return clarify('uncertain_charge');
  if (/\b(?:driver|meter)\s*\d+\s*(?:years|minutes|days|hours|km|people|passengers)\b/.test(q))
    return clarify('non_monetary_number');
  const demand =
    /(?:driver|चालक|ड्रायव्हर|ड्राइवर|रिक्षावाला|ऑटोवाला)\s*(?:ne |is |was |ने |ने)?\s*(?:(?:ask(?:s|ing|ed)?|demand(?:s|ing|ed)?|charg(?:es|ing|ed)|quoted|wants)\s*(?:for |me )?)?(?:₹|rs\.?)?\s*\d|\d+\s*(?:रुपये|रुपए|रु|rupees)?\s*(?:माग|मांग|माँग|maang)/.test(
      q,
    );
  const reading =
    /(?:\bmeter\b|मीटर|app (?:shows|fare)|fare on (?:the )?app|ऐप पर|ॲपवर)\s*(?:shows?|reading|is|was|वर|दिखा रहा है|दाखवत आहे|:)?\s*₹?\s*\d/.test(
      q,
    );
  const distance = /\d\s*(?:kms?\b|kilomet(?:er|re)|किमी|किलोमीटर)/.test(q);
  const asked = /\b(?:asked|asking|demanded|quoted)\s*(?:for )?₹?\s*\d/.test(q);
  const fare = /\b(?:auto|cab|taxi|rickshaw|ride|fare|bhada|kiraya)\b|किराया|भाडे|ऑटो|रिक्षा|कैब|कॅब/.test(
    q,
  );
  if (
    /\b(?:mumbai|delhi|london|america|dubai|japan|chennai|goa|bangalore|bengaluru|nashik)\b|मुंबई|दिल्ली|अमेरिका/.test(
      q,
    )
  )
    return decline('outside_region');
  if (
    link &&
    /\bfrom .+ to | ते | से | se .+ (?:tak|ko)/.test(q) &&
    !localPair &&
    !places.length &&
    !/pune|pcmc|पुणे|mit wpu/.test(q)
  )
    return clarify('unverified_route');
  if (
    localPair &&
    !demand &&
    !reading &&
    /\b(?:want|plan|holiday|walk|jog|cycle|bus|metro ride|train|ticket|weather|traffic|directions|shift|visit|travel next)\b/.test(
      q,
    )
  )
    return clarify('route_without_check');
  if (localPair) return { action: 'estimate', reason: 'local_route' };
  if (
    demand ||
    reading ||
    (asked &&
      (distance ||
        (hasRide &&
          /^(?:asked|asking|demanded|quoted)\s*(?:for )?₹?\s*\d+(?: rupees)?[.!]?$/.test(q)))) ||
    /overcharged|जास्त पैसे घेतले/.test(q)
  )
    return { action: 'compare', reason: 'ride_evidence' };
  if (
    distance &&
    (fare ||
      (hasRide && /^(?:actually |distance (?:is )?)?\d+(?:\.\d+)?\s*(?:km|किमी|किलोमीटर)[.!]?$/.test(q)))
  )
    return { action: 'estimate', reason: 'ride_distance' };
  if (
    hasRide &&
    (/^(?:undo|switch to (?:cab|auto)|(?:add |remove )?\d+ bags?|night fare|day fare|recalculate|check (?:my |the )?fare|calculate my actual fare)[.!]?$/.test(
      q,
    ) ||
      (places.length && /^(?:actually |change )?(?:destination|pickup|drop|origin)\b/.test(q)) ||
      /^(?:at )?\d{1,2}(?::\d\d)?\s*(?:am|pm)$|रात्री \d+ वाजता प्रवास|^(?:scan (?:meter|plate)|check saved trips)/.test(
        q,
      ))
  )
    return { action: 'update', reason: 'ride_correction' };
  if (fare && !places.length && /\b(?:from|to|in)\s+[a-z]/.test(q)) return decline('unsupported_route');
  if (fare || places.length || distance || /₹|\d|meter|मीटर/.test(q))
    return clarify('insufficient_ride_evidence');
  return decline('unrelated');
}

export function screenRideTurn(query, language, mode, hasRide) {
  const intent = classifyRideTurn(query, hasRide);
  if (['estimate', 'compare', 'update', 'history', 'tariff'].includes(intent.action)) return null;
  const reply = (copy[language] || copy.en)[intent.action];
  return {
    intent,
    mode,
    language,
    reply,
    summary: reply,
    spokenReply: reply,
    journeyState: null,
    journeyPatch: {},
    evaluation: null,
    expectedFareResult: null,
    investigationResult: null,
    complaintDraft: null,
    toolsInvoked: [],
  };
}
