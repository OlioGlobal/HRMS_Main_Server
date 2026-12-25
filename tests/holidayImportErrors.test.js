/**
 * Holiday import shows a clear message when Nager.Date has no data for a country.
 * The network call is mocked: no database or internet needed.
 */
const test   = require('node:test');
const assert = require('node:assert');
const { fetchNagerHolidays } = require('../src/services/holiday/holiday.service');

const realFetch = global.fetch;
const mockFetch = (status, body) => {
  global.fetch = async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
};
test.afterEach(() => { global.fetch = realFetch; });

test('empty reply (204) with no Google key says no data, add manually', async () => {
  delete process.env.GOOGLE_CALENDAR_API_KEY;
  mockFetch(204);
  await assert.rejects(() => fetchNagerHolidays('IN', 2027), (e) =>
    e.statusCode === 404 && /No holiday data available for IN/.test(e.message) && /manually/.test(e.message));
});

test('unknown code (404, e.g. UK) tells the user to use a valid 2-letter code', async () => {
  mockFetch(404);
  await assert.rejects(() => fetchNagerHolidays('UK', 2027), (e) =>
    e.statusCode === 404 && /not recognised/.test(e.message) && /GB/.test(e.message));
});

test('other failures keep the generic message', async () => {
  mockFetch(500);
  await assert.rejects(() => fetchNagerHolidays('US', 2027), (e) =>
    e.statusCode === 502 && /Failed to fetch holidays for US\/2027/.test(e.message));
});

test('a normal reply is still mapped as before', async () => {
  mockFetch(200, [{ localName: 'Independence Day', name: 'Independence Day', date: '2027-07-04', global: true }]);
  const out = await fetchNagerHolidays('US', 2027);
  assert.deepStrictEqual(out, [{
    name: 'Independence Day', date: '2027-07-04', type: 'national',
    isOptional: false, source: 'imported', description: null,
  }]);
});

const googleEvents = [
  { start: { date: '2027-01-26' }, summary: 'Republic Day', description: 'Public holiday\nTo hide observances...' },
  { start: { date: '2027-09-04' }, summary: 'Ganesh Chaturthi', description: 'Observance\nTo hide observances...' },
];
const mockNagerEmptyThenGoogle = (googleStatus, googleBody) => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(url);
    if (url.includes('date.nager.at')) return { ok: true, status: 204 };
    return { ok: googleStatus === 200, status: googleStatus, json: async () => googleBody };
  };
  return urls;
};

test('country Nager has no data for falls back to Google and maps types', async () => {
  process.env.GOOGLE_CALENDAR_API_KEY = 'test-key';
  const urls = mockNagerEmptyThenGoogle(200, { items: googleEvents });
  const out = await fetchNagerHolidays('IN', 2027);
  assert.deepStrictEqual(out.map((h) => [h.name, h.date, h.type]), [
    ['Republic Day', '2027-01-26', 'national'],
    ['Ganesh Chaturthi', '2027-09-04', 'optional'],
  ]);
  assert.ok(out.every((h) => h.source === 'imported' && h.isOptional === false));
  assert.ok(urls[1].includes('en.indian') && urls[1].includes('timeMin=2027-01-01') && urls[1].includes('key=test-key'));
});

test('no Google calendar for the country keeps the no-data message', async () => {
  process.env.GOOGLE_CALENDAR_API_KEY = 'test-key';
  mockNagerEmptyThenGoogle(200, { items: [] });
  await assert.rejects(() => fetchNagerHolidays('ZZ', 2027), (e) => /No holiday data available for ZZ/.test(e.message));
});

test('Google failure gives the generic fetch message', async () => {
  process.env.GOOGLE_CALENDAR_API_KEY = 'test-key';
  mockNagerEmptyThenGoogle(403, {});
  await assert.rejects(() => fetchNagerHolidays('IN', 2027), (e) =>
    e.statusCode === 502 && /Failed to fetch holidays for IN\/2027/.test(e.message));
});
