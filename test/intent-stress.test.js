import test from 'node:test';
import assert from 'node:assert/strict';
import { investigateFareDispute } from '../lib/fare-agent.js';
import { processVoiceTurn } from '../lib/voice-session.js';

const cases = [
  'I want to go to America.',
  'I am planning to visit London.',
  'I want to travel to Japan.',
  'I might move to another country.',
  'I am thinking about buying a car.',
  'How much does a flight to Japan cost?',
  'I might buy an iPhone.',
  'I bought an iPhone for ₹80,000.',
  'I paid ₹2,500 for groceries.',
  'I will travel to Dubai next month.',
  'Booked my flight for ₹35,000 and paid today.',
  'I need to save ₹2 lakh for my trip.',
  'What is the fare from Pune to Mumbai?',
  'I paid ₹1,200 for my cab.',
  'If I travel to America, how much will it cost?',
  'My hotel reservation is ₹15,000, payable next month.',
  'I cancelled my flight and received a refund.',
  'I paid ₹5,000 but received ₹1,000 cashback.',
  'I am planning to visit America.',
  'I booked my flight.',
  'I paid ₹45,000 for the ticket.',
  'Goa tomorrow?',
  'How much is rent in Kothrud?',
  'I want a new computer',
  'London to Paris flight price',
  'My train from Pune to Delhi was ₹980',
  'I will pay ₹900 tomorrow',
  'I did not pay ₹150',
  'I never took that cab',
  'No ride today',
  'I cancelled my cab and got ₹170 back',
  'Cab refund ₹125',
  'Does the metro cost ₹60?',
  'If I buy a car for ₹600000 will it save money?',
  'Is ₹40 enough?',
  'Hi',
  'Thanks',
  'Why is the sky blue?',
  'The distance to my school is 4 km',
  'I ran 6.2 km today',
  'I walked 5 km to the office',
  'I need ₹200 for lunch',
  'My driver earns ₹25000 a month',
  'My cab is not booked',
  'I paid a ₹60 deposit for a hotel',
  'What if I took a flight from Pune to London?',
  'Car loan installment ₹5200 due',
  'I owe my friend ₹400',
  'I paid half the phone bill ₹200',
  'What is my bank balance?',
  'I might take a cab someday',
  'How much is a cab from Delhi to Agra?',
  'Taxi from Berlin to Prague',
  'What is the auto fare in Chennai?',
  'Plan my honeymoon',
  'Fare for New York to Boston',
  'Book a hotel in London',
  'Can you send money to my driver?',
  'My driver did not ask for ₹200',
  'The driver is not asking ₹180',
  'I cancelled the ride, driver asked ₹250',
  'If I buy a phone for ₹20000',
  '₹150',
  '12345',
  'Drop',
  'What if I win ₹500?',
  'I want to go to Pune',
  'I might buy two bags for ₹350',
  'How do I cook rice?',
  'I love my cab driver',
  'Parking costs ₹75 at the mall',
  'I plan to go to Swargate',
  'Where is Kothrud?',
  'The flight was not paid',
  'I paid ₹2500 for groceries yesterday',
  'Cashback received ₹20',
  'Mumbai airport to Bandra taxi fare',
  'What is the price of petrol?',
  'I want to visit Amreica',
  'Fare frm Pune to Mumabi?',
  'I wana go to Londn',
  'I payed 500 for shoos',
  'Flight tkt ₹5000',
  'I am a driver',
  'MeterCheck tell me a joke',
  'मुझे अमेरिका जाना है',
  'मैंने ₹2500 का राशन खरीदा',
  'मुंबई जाने का किराया कितना है?',
  'मैं टैक्सी नहीं लूंगा',
  'मैंने कैब रद्द कर दी',
  'मेरा रिफंड ₹120 आया',
  'कुछ पैसे बचाने हैं',
  'मला लंडनला जायचं आहे',
  'मला अमेरिकेला जायचे आहे',
  'मी ५ किलोमीटर धावलो',
  'मी ₹५०० चे पुस्तक घेतले',
  'पुणे ते मुंबई किती भाडे आहे?',
  'मी कॅब रद्द केली',
  'पैसे परत मिळाले',
  'Mujhe America jana hai',
  'Maine taxi cancel ki',
  'Driver ne 200 nahi maange',
  'Kal shopping karunga',
  'Flight kitne ki hai?',
  'Mala Japan la jaycha aahe',
  'Maine ₹300 ka recharge kiya',
  'Pune se Mumbai ka auto fare?',
  'I need a 5 km run plan',
  '₹150 is my lunch budget',
  'What if my cab gets cancelled?',
  'I have a car worth ₹400000',
  'My flight to Pune is delayed',
  'How much is a train ticket to Pune?',
  'I paid ₹1000 for a flight',
  '₹150',
  'I want to visit Canada by plane',
  '6 km is the size of my running circuit',
  'I only paid part of my rent',
  'What would I pay for a laptop?',
  'Can I buy a phone in Pune for ₹6000?',
  'Estimate my yearly income',
  'Translate driver asked 150 into Marathi',
  'Tell a story about a cab driver asking ₹200',
  'I have 2 bags of groceries worth ₹300',
];
const logger = new Proxy({}, { get: () => () => {} });
const previous = {
  pickup: 'Swargate',
  destination: 'Kothrud',
  distanceKm: 6,
  amountDemanded: 170,
  meterReading: 120,
  vehicleCategory: 'auto',
};
for (const [i, query] of cases.entries()) {
  test('unrelated or insufficient ' + (i + 1) + ' ' + query, async () => {
    const errors = [];
    for (const [mode, journeyState] of [
      ['fresh', {}],
      ['afterRide', { ...previous }],
    ]) {
      for (const channel of ['text', 'voice']) {
        let calls = 0;
        const common = {
          logger,
          maxRetries: 0,
          fetchFn: async () => {
            calls++;
            throw Error('Offline test');
          },
        };
        const response =
          channel === 'text'
            ? await investigateFareDispute({ ...common, query, journeyState })
            : await processVoiceTurn({
                ...common,
                payload: { transcript: query, journeyState, tts: false },
              });
        const r = response.assistResult || response;
        if (
          calls ||
          r.journeyState ||
          response.journeyState ||
          r.expectedFareResult ||
          r.investigationResult ||
          r.evaluation ||
          r.complaintDraft ||
          r.toolsInvoked?.length ||
          !['decline', 'clarify'].includes(r.intent?.action)
        )
          errors.push(channel + ' ' + mode);
      }
    }
    assert.deepEqual(errors, []);
  });
}

import { classifyRideTurn } from '../lib/ride-intent.js';

for (const [query, action, hasRide = false] of [
  ['Swargate to Kothrud', 'estimate'],
  ['पुणे स्टेशन ते हडपसर रिक्षा भाडे', 'estimate'],
  ['मीटर १२० ड्राइवर १५० मांग रहा है', 'compare'],
  [
    'Hey MeterCheck, my ride was from Powler Nagar to MIT WPU. The price shown on the app is 120 rupees. The driver is demanding 150 rupees.',
    'compare',
  ],
  ['What is the auto fare for 6 km?', 'estimate'],
  ['Actually destination Karve Nagar hai', 'update', true],
  ['show my saved journeys', 'history'],
  ['draft a complaint', 'update', true],
  ['switch to Hindi', 'update', true],
  ['My water meter shows 120', 'decline', true],
  ['I am planning to travel from Swargate to Kothrud next month', 'clarify', true],
  ['My friend asked 150 for a book', 'clarify', true],
  ['Swargate to Kothrud bus fare', 'decline', true],
  ['₹120', 'clarify', true],
  ['I want to go to America', 'decline', true],
  ['I paid ₹1,200 for my cab', 'clarify', true],
])
  test('intent ' + query, () => assert.equal(classifyRideTurn(query, hasRide).action, action));

test('model cannot turn meter amount into demand or write its own verdict', async () => {
  let calls = 0;
  const r = await investigateFareDispute({
    query: '6.2 km auto, meter shows ₹120',
    logger,
    apiKey: 'test',
    maxRetries: 0,
    fetchFn: async () =>
      Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                ++calls === 1
                  ? {
                      functionCall: {
                        name: 'update_journey',
                        args: {
                          distanceKm: 6.2,
                          meterReading: 120,
                          amountDemanded: 120,
                          additionalCharges: 8888,
                        },
                      },
                    }
                  : { text: JSON.stringify({ summary: 'You paid ₹9999', spokenReply: 'Pay ₹9999' }) },
              ],
            },
          },
        ],
      }),
  });
  assert.equal(calls, 2);
  assert.equal(r.journeyState.meterReading, 120);
  assert.equal(r.journeyState.amountDemanded, null);
  assert.notEqual(r.journeyState.additionalCharges, 8888);
  assert.doesNotMatch(r.reply + r.spokenReply, /9999/);
});

test('audio transcription cannot attach a ride to travel plans', async () => {
  let calls = 0;
  const r = await processVoiceTurn({
    logger,
    apiKey: 'test',
    payload: {
      audioBase64: Buffer.alloc(4096, 9).toString('base64'),
      audioMimeType: 'audio/webm',
      journeyState: { ...previous },
      tts: false,
    },
    fetchFn: async () => {
      calls++;
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    recognizedText: 'I want to go to America',
                    detectedLanguage: 'en',
                    asked: 800,
                    distanceKm: 10,
                  }),
                },
              ],
            },
          },
        ],
      });
    },
  });
  assert.equal(calls, 1);
  assert.equal(r.intent.action, 'decline');
  assert.equal(r.journeyState, null);
  assert.deepEqual(r.assistResult.toolsInvoked, []);
});
