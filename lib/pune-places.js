const PUNE_GAZETTEER = Object.freeze([
  {
    canonical: 'Hinjewadi Phase 3',
    lat: 18.5825,
    lng: 73.6889,
    patterns: [/hinj[ea]wadi\s*phase\s*3/i, /हिंजवडी\s*फेज\s*3/i],
  },
  {
    canonical: 'Hinjewadi Phase 2',
    lat: 18.5973,
    lng: 73.7186,
    patterns: [/hinj[ea]wadi\s*phase\s*2/i, /हिंजवडी\s*फेज\s*2/i],
  },
  {
    canonical: 'Hinjewadi Phase 1',
    lat: 18.5913,
    lng: 73.7389,
    patterns: [/hinj[ea]wadi\s*phase\s*1/i, /हिंजवडी\s*फेज\s*1/i],
  },
  {
    canonical: 'Hinjewadi',
    lat: 18.5913,
    lng: 73.7389,
    patterns: [/\bhinj[ea]wadi\b/i, /हिंजवडी/, /हिंजेवाडी/],
  },
  {
    canonical: 'Shivajinagar Metro Station',
    lat: 18.5314,
    lng: 73.8446,
    patterns: [/shivajinagar\s*metro(?:\s*station)?/i, /शिवाजीनगर\s*मेट्रो/],
  },
  {
    canonical: 'Shivajinagar',
    lat: 18.5314,
    lng: 73.8446,
    patterns: [/\bshivaji\s*nagar\b/i, /\bshivajinagar\b/i, /शिवाजीनगर/, /शिवाजी\s*नगर/],
  },
  {
    canonical: 'Pune Railway Station',
    lat: 18.5289,
    lng: 73.8744,
    patterns: [/pune\s*(?:railway\s*)?station/i, /पुणे\s*(?:रेल्वे\s*)?स्टेशन/],
  },
  {
    canonical: 'Swargate',
    lat: 18.5018,
    lng: 73.8636,
    patterns: [/\bswargate(?:\s*bus\s*stand)?\b/i, /स्वारगेट/],
  },
  {
    canonical: 'Kothrud',
    lat: 18.5074,
    lng: 73.8077,
    patterns: [/\bkothrud(?:\s*stand|\s*depot)?\b/i, /कोथरूड/, /कोथरुड/],
  },
  {
    canonical: 'Karve Nagar',
    lat: 18.4896,
    lng: 73.8199,
    patterns: [/\bkarve\s*nagar\b/i, /\bkarvenagar\b/i, /कर्वे\s*नगर/, /कर्वेनगर/],
  },
  {
    canonical: 'Hadapsar',
    lat: 18.5089,
    lng: 73.9259,
    patterns: [/\bhadapsar(?:\s*gadital)?\b/i, /हडपसर/],
  },
  {
    canonical: 'Magarpatta',
    lat: 18.5158,
    lng: 73.9272,
    patterns: [/\bmagarpatta(?:\s*city)?\b/i, /मगरपट्टा/],
  },
  {
    canonical: 'Kharadi',
    lat: 18.5515,
    lng: 73.9498,
    patterns: [/\bkharadi(?:\s*eon(?:\s*it\s*park)?)?\b/i, /खराडी/],
  },
  {
    canonical: 'Viman Nagar',
    lat: 18.5679,
    lng: 73.9143,
    patterns: [/\bviman\s*nagar\b/i, /\bvimannagar\b/i, /विमान\s*नगर/, /विमाननगर/],
  },
  {
    canonical: 'Pune Airport',
    lat: 18.5821,
    lng: 73.9197,
    patterns: [/\b(?:pune\s*)?airport\b/i, /\blohegaon\b/i, /विमानतळ/, /एयरपोर्ट/, /लोहगाव/],
  },
  {
    canonical: 'Wakad',
    lat: 18.5987,
    lng: 73.7604,
    patterns: [/\bwakad(?:\s*chowk)?\b/i, /वाकड/],
  },
  {
    canonical: 'Baner',
    lat: 18.559,
    lng: 73.7868,
    patterns: [/\bbaner(?:\s*road)?\b/i, /बाणेर/, /बानेर/],
  },
  {
    canonical: 'Balewadi',
    lat: 18.5756,
    lng: 73.7722,
    patterns: [/\bbalewadi\b/i, /बालेवाडी/],
  },
  {
    canonical: 'Aundh',
    lat: 18.558,
    lng: 73.8075,
    patterns: [/\baundh\b/i, /औंध/],
  },
  {
    canonical: 'Pashan',
    lat: 18.5415,
    lng: 73.7925,
    patterns: [/\bpashan\b/i, /पाषाण/],
  },
  {
    canonical: 'Bavdhan',
    lat: 18.5135,
    lng: 73.7799,
    patterns: [/\bbavdhan\b/i, /बावधन/],
  },
  {
    canonical: 'Warje',
    lat: 18.4865,
    lng: 73.7968,
    patterns: [/\bwarje\b/i, /वारजे/],
  },
  {
    canonical: 'Katraj',
    lat: 18.4529,
    lng: 73.8652,
    patterns: [/\bkatraj(?:\s*chowk)?\b/i, /कात्रज/],
  },
  {
    canonical: 'Deccan Gymkhana',
    lat: 18.5167,
    lng: 73.8415,
    patterns: [/\bdeccan(?:\s*gymkhana)?\b/i, /डेक्कन/],
  },
  {
    canonical: 'FC Road',
    lat: 18.5236,
    lng: 73.8416,
    patterns: [/\bfc\s*road\b/i, /\bfergusson\s*college\s*road\b/i, /एफसी\s*रोड/],
  },
  {
    canonical: 'JM Road',
    lat: 18.5223,
    lng: 73.8474,
    patterns: [/\bjm\s*road\b/i, /जेएम\s*रोड/],
  },
  {
    canonical: 'Koregaon Park',
    lat: 18.5362,
    lng: 73.894,
    patterns: [/\bkoregaon\s*park\b/i, /कोरेगाव\s*पार्क/],
  },
  {
    canonical: 'Kalyani Nagar',
    lat: 18.5463,
    lng: 73.9033,
    patterns: [/\bkalyani\s*nagar\b/i, /कल्याणी\s*नगर/],
  },
  {
    canonical: 'Camp',
    lat: 18.5136,
    lng: 73.8789,
    patterns: [/\bpune\s*camp\b/i, /\bmg\s*road\b/i, /कॅम्प/],
  },
  {
    canonical: 'Yerwada',
    lat: 18.5529,
    lng: 73.8796,
    patterns: [/\byerwada\b/i, /\byerawada\b/i, /येरवडा/],
  },
  {
    canonical: 'Pimpri',
    lat: 18.6298,
    lng: 73.7997,
    patterns: [/\bpimpri\b/i, /पिंपरी/],
  },
  {
    canonical: 'Chinchwad',
    lat: 18.6492,
    lng: 73.7707,
    patterns: [/\bchinchwad\b/i, /चिंचवड/],
  },
  {
    canonical: 'Akurdi',
    lat: 18.6505,
    lng: 73.7785,
    patterns: [/\bakurdi\b/i, /आकुर्डी/],
  },
  {
    canonical: 'Nigdi',
    lat: 18.6656,
    lng: 73.7709,
    patterns: [/\bnigdi\b/i, /निगडी/],
  },
  {
    canonical: 'Bhosari',
    lat: 18.6298,
    lng: 73.8477,
    patterns: [/\bbhosari\b/i, /भोसरी/],
  },
  {
    canonical: 'Pimple Saudagar',
    lat: 18.5982,
    lng: 73.7924,
    patterns: [/\bpimple\s*saudagar\b/i, /पिंपळे\s*सौदागर/],
  },
  {
    canonical: 'Wagholi',
    lat: 18.5808,
    lng: 73.9787,
    patterns: [/\bwagholi\b/i, /वाघोली/],
  },
  {
    canonical: 'Kondhwa',
    lat: 18.4771,
    lng: 73.8907,
    patterns: [/\bkondhwa\b/i, /कोंढवा/],
  },
  {
    canonical: 'Sinhagad Road',
    lat: 18.4795,
    lng: 73.8245,
    patterns: [/\bsinhagad\s*road\b/i, /सिंहगड\s*रोड/],
  },
  {
    canonical: 'Chakan',
    lat: 18.7606,
    lng: 73.8636,
    patterns: [/\bchakan\b/i, /चाकण/],
  },
]);

export function findGazetteerPlace(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const entry of PUNE_GAZETTEER) {
    if (entry.canonical.toLowerCase() === trimmed.toLowerCase()) {
      return entry;
    }
    if (entry.patterns.some((re) => re.test(trimmed))) {
      return entry;
    }
  }
  return null;
}

export function scanOrderedGazetteerPlaces(text) {
  const hits = [];
  for (const entry of PUNE_GAZETTEER) {
    let earliestIdx = Infinity;
    for (const re of entry.patterns) {
      const m = re.exec(text);
      if (m && m.index < earliestIdx) {
        earliestIdx = m.index;
      }
    }
    if (earliestIdx < Infinity) {
      hits.push({ entry, index: earliestIdx });
    }
  }
  hits.sort((a, b) => a.index - b.index);

  // Deduplicate overlapping canonical places (e.g. "Shivajinagar Metro Station" vs "Shivajinagar")
  const deduped = [];
  for (const hit of hits) {
    const overlapsExisting = deduped.some(
      (prev) =>
        Math.abs(prev.index - hit.index) <= 4 &&
        (prev.entry.canonical.includes(hit.entry.canonical) ||
          hit.entry.canonical.includes(prev.entry.canonical)),
    );
    if (!overlapsExisting) {
      deduped.push(hit);
    }
  }
  return deduped.map((h) => h.entry);
}
