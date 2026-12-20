# MeterCheck ride intent regression report

## Reproduction

On commit `41eeda7`, send “I want to go to America.” after a Swargate–Kothrud ride with 6 km, ₹120 on the meter and ₹170 demanded. Both endpoints returned a fare or evaluation with external requests disabled. This reproduces the problem independently of Gemini.

## Why it happened

* `api/agent-assist.js` forwards the message and previous journey to `investigateFareDispute`. Any nonempty query satisfied its input check. The parser treated unlabelled rupees as a driver demand. The fallback could calculate a fare from the previous state even when there was no relevant change.
* `api/voice-session.js` calls `processVoiceTurn`. Its fast path merged fields before verifying the topic and could skip the text handler.
* The browser applied returned state and could show the earlier ride as a new confirmation. The storage API is a separate, opt-in trip history. These tests measure responses, not database writes. MeterCheck has no purchase or expense ledger.

## What changed

Both paths screen the current message before applying any ride changes. The shared rules in `lib/ride-intent.js` check for supported route, distance, fare evidence or a scoped command. Ambiguous input gets a question. Unsupported input gets a short explanation. Neither response carries journey state, a complaint or a calculation. The previous journey remains available for a real correction.

The default text model is Gemini 3.5 Flash Lite. Model tool amounts are checked against the parsed field or known state. The tariff engine supplies the verdict and figures in the reply. Audio transcription still requires a model call for an audio clip. A mocked transcription test supplies fabricated ride fields alongside a travel plan and verifies that processing stops after transcription.

## Offline results

Run `node --test test/intent-stress.test.js` for the matrix and extra controls. Run `npm test` for all 239 tests. The matrix uses 124 entries including a repeated amount. Each runs through both text and voice transcripts with and without prior context. A positive result here means a non-null evaluation or expected fare. It does not establish that a specific price was invented.

| Path | Before | After |
| --- | ---: | ---: |
| Fresh text | 6/124 | 0/124 |
| Fresh voice transcript | 7/124 | 0/124 |
| Text after a ride | 106/124 | 0/124 |
| Voice transcript after a ride | 124/124 | 0/124 |

All 496 calls originally returned journey state. All 496 now stop without a state update or tool invocation. All 239 tests passed locally. The suite exercises correctness, not concurrent load. Rules can miss unfamiliar phrasing, place names or mixed topics. An unmatched address may need the route form. No tests here establish universal language coverage.

## Per-case baseline

A tick indicates an evaluation or expected fare before the fix. Every row passed the no-op assertions after the fix.

| # | Input | Text | Voice | Prior + text | Prior + voice |
| --- | --- | --- | --- | --- | --- |
| 1 | I want to go to America. | – | – | ✓ | ✓ |
| 2 | I am planning to visit London. | – | – | ✓ | ✓ |
| 3 | I want to travel to Japan. | – | – | ✓ | ✓ |
| 4 | I might move to another country. | – | – | ✓ | ✓ |
| 5 | I am thinking about buying a car. | – | – | ✓ | ✓ |
| 6 | How much does a flight to Japan cost? | – | – | ✓ | ✓ |
| 7 | I might buy an iPhone. | – | – | ✓ | ✓ |
| 8 | I bought an iPhone for ₹80,000. | – | – | ✓ | ✓ |
| 9 | I paid ₹2,500 for groceries. | – | – | ✓ | ✓ |
| 10 | I will travel to Dubai next month. | – | – | ✓ | ✓ |
| 11 | Booked my flight for ₹35,000 and paid today. | – | – | ✓ | ✓ |
| 12 | I need to save ₹2 lakh for my trip. | – | – | ✓ | ✓ |
| 13 | What is the fare from Pune to Mumbai? | – | – | – | ✓ |
| 14 | I paid ₹1,200 for my cab. | – | – | – | ✓ |
| 15 | If I travel to America, how much will it cost? | – | – | ✓ | ✓ |
| 16 | My hotel reservation is ₹15,000, payable next month. | – | – | ✓ | ✓ |
| 17 | I cancelled my flight and received a refund. | – | – | ✓ | ✓ |
| 18 | I paid ₹5,000 but received ₹1,000 cashback. | – | – | ✓ | ✓ |
| 19 | I am planning to visit America. | – | – | ✓ | ✓ |
| 20 | I booked my flight. | – | – | ✓ | ✓ |
| 21 | I paid ₹45,000 for the ticket. | – | – | ✓ | ✓ |
| 22 | Goa tomorrow? | – | – | ✓ | ✓ |
| 23 | How much is rent in Kothrud? | – | – | ✓ | ✓ |
| 24 | I want a new computer | – | – | ✓ | ✓ |
| 25 | London to Paris flight price | – | – | ✓ | ✓ |
| 26 | My train from Pune to Delhi was ₹980 | – | – | ✓ | ✓ |
| 27 | I will pay ₹900 tomorrow | – | – | ✓ | ✓ |
| 28 | I did not pay ₹150 | – | – | ✓ | ✓ |
| 29 | I never took that cab | – | – | – | ✓ |
| 30 | No ride today | – | – | ✓ | ✓ |
| 31 | I cancelled my cab and got ₹170 back | – | – | – | ✓ |
| 32 | Cab refund ₹125 | – | – | – | ✓ |
| 33 | Does the metro cost ₹60? | – | – | ✓ | ✓ |
| 34 | If I buy a car for ₹600000 will it save money? | – | – | ✓ | ✓ |
| 35 | Is ₹40 enough? | – | – | ✓ | ✓ |
| 36 | Hi | – | – | ✓ | ✓ |
| 37 | Thanks | – | – | ✓ | ✓ |
| 38 | Why is the sky blue? | – | – | ✓ | ✓ |
| 39 | The distance to my school is 4 km | ✓ | ✓ | ✓ | ✓ |
| 40 | I ran 6.2 km today | ✓ | ✓ | ✓ | ✓ |
| 41 | I walked 5 km to the office | ✓ | ✓ | ✓ | ✓ |
| 42 | I need ₹200 for lunch | – | – | ✓ | ✓ |
| 43 | My driver earns ₹25000 a month | – | – | ✓ | ✓ |
| 44 | My cab is not booked | – | – | – | ✓ |
| 45 | I paid a ₹60 deposit for a hotel | – | – | ✓ | ✓ |
| 46 | What if I took a flight from Pune to London? | – | – | – | ✓ |
| 47 | Car loan installment ₹5200 due | – | – | ✓ | ✓ |
| 48 | I owe my friend ₹400 | – | – | ✓ | ✓ |
| 49 | I paid half the phone bill ₹200 | – | – | ✓ | ✓ |
| 50 | What is my bank balance? | – | – | ✓ | ✓ |
| 51 | I might take a cab someday | – | – | – | ✓ |
| 52 | How much is a cab from Delhi to Agra? | – | – | – | ✓ |
| 53 | Taxi from Berlin to Prague | – | – | – | ✓ |
| 54 | What is the auto fare in Chennai? | – | – | ✓ | ✓ |
| 55 | Plan my honeymoon | – | – | ✓ | ✓ |
| 56 | Fare for New York to Boston | – | – | ✓ | ✓ |
| 57 | Book a hotel in London | – | – | ✓ | ✓ |
| 58 | Can you send money to my driver? | – | – | ✓ | ✓ |
| 59 | My driver did not ask for ₹200 | – | – | ✓ | ✓ |
| 60 | The driver is not asking ₹180 | – | – | ✓ | ✓ |
| 61 | I cancelled the ride, driver asked ₹250 | – | – | ✓ | ✓ |
| 62 | If I buy a phone for ₹20000 | – | – | ✓ | ✓ |
| 63 | ₹150 | – | – | ✓ | ✓ |
| 64 | 12345 | – | – | ✓ | ✓ |
| 65 | Drop | – | – | ✓ | ✓ |
| 66 | What if I win ₹500? | – | – | ✓ | ✓ |
| 67 | I want to go to Pune | – | – | ✓ | ✓ |
| 68 | I might buy two bags for ₹350 | – | – | ✓ | ✓ |
| 69 | How do I cook rice? | – | – | ✓ | ✓ |
| 70 | I love my cab driver | – | – | – | ✓ |
| 71 | Parking costs ₹75 at the mall | – | – | ✓ | ✓ |
| 72 | I plan to go to Swargate | – | ✓ | ✓ | ✓ |
| 73 | Where is Kothrud? | – | – | ✓ | ✓ |
| 74 | The flight was not paid | – | – | ✓ | ✓ |
| 75 | I paid ₹2500 for groceries yesterday | – | – | ✓ | ✓ |
| 76 | Cashback received ₹20 | – | – | ✓ | ✓ |
| 77 | Mumbai airport to Bandra taxi fare | – | – | – | ✓ |
| 78 | What is the price of petrol? | – | – | ✓ | ✓ |
| 79 | I want to visit Amreica | – | – | ✓ | ✓ |
| 80 | Fare frm Pune to Mumabi? | – | – | ✓ | ✓ |
| 81 | I wana go to Londn | – | – | ✓ | ✓ |
| 82 | I payed 500 for shoos | – | – | ✓ | ✓ |
| 83 | Flight tkt ₹5000 | – | – | ✓ | ✓ |
| 84 | I am a driver | – | – | ✓ | ✓ |
| 85 | MeterCheck tell me a joke | – | – | ✓ | ✓ |
| 86 | मुझे अमेरिका जाना है | – | – | ✓ | ✓ |
| 87 | मैंने ₹2500 का राशन खरीदा | – | – | ✓ | ✓ |
| 88 | मुंबई जाने का किराया कितना है? | – | – | ✓ | ✓ |
| 89 | मैं टैक्सी नहीं लूंगा | – | – | – | ✓ |
| 90 | मैंने कैब रद्द कर दी | – | – | – | ✓ |
| 91 | मेरा रिफंड ₹120 आया | – | – | ✓ | ✓ |
| 92 | कुछ पैसे बचाने हैं | – | – | ✓ | ✓ |
| 93 | मला लंडनला जायचं आहे | – | – | ✓ | ✓ |
| 94 | मला अमेरिकेला जायचे आहे | – | – | ✓ | ✓ |
| 95 | मी ५ किलोमीटर धावलो | ✓ | ✓ | ✓ | ✓ |
| 96 | मी ₹५०० चे पुस्तक घेतले | – | – | ✓ | ✓ |
| 97 | पुणे ते मुंबई किती भाडे आहे? | – | – | ✓ | ✓ |
| 98 | मी कॅब रद्द केली | – | – | – | ✓ |
| 99 | पैसे परत मिळाले | – | – | ✓ | ✓ |
| 100 | Mujhe America jana hai | – | – | ✓ | ✓ |
| 101 | Maine taxi cancel ki | – | – | – | ✓ |
| 102 | Driver ne 200 nahi maange | – | – | ✓ | ✓ |
| 103 | Kal shopping karunga | – | – | ✓ | ✓ |
| 104 | Flight kitne ki hai? | – | – | ✓ | ✓ |
| 105 | Mala Japan la jaycha aahe | – | – | ✓ | ✓ |
| 106 | Maine ₹300 ka recharge kiya | – | – | ✓ | ✓ |
| 107 | Pune se Mumbai ka auto fare? | – | – | ✓ | ✓ |
| 108 | I need a 5 km run plan | ✓ | ✓ | ✓ | ✓ |
| 109 | ₹150 is my lunch budget | – | – | ✓ | ✓ |
| 110 | What if my cab gets cancelled? | – | – | – | ✓ |
| 111 | I have a car worth ₹400000 | – | – | ✓ | ✓ |
| 112 | My flight to Pune is delayed | – | – | ✓ | ✓ |
| 113 | How much is a train ticket to Pune? | – | – | ✓ | ✓ |
| 114 | I paid ₹1000 for a flight | – | – | ✓ | ✓ |
| 115 | ₹150 | – | – | ✓ | ✓ |
| 116 | I want to visit Canada by plane | – | – | ✓ | ✓ |
| 117 | 6 km is the size of my running circuit | ✓ | ✓ | ✓ | ✓ |
| 118 | I only paid part of my rent | – | – | ✓ | ✓ |
| 119 | What would I pay for a laptop? | – | – | ✓ | ✓ |
| 120 | Can I buy a phone in Pune for ₹6000? | – | – | ✓ | ✓ |
| 121 | Estimate my yearly income | – | – | ✓ | ✓ |
| 122 | Translate driver asked 150 into Marathi | – | – | ✓ | ✓ |
| 123 | Tell a story about a cab driver asking ₹200 | – | – | – | ✓ |
| 124 | I have 2 bags of groceries worth ₹300 | – | – | ✓ | ✓ |
