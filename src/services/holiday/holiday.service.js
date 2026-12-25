const PublicHoliday          = require('../../models/PublicHoliday');
const EmployeeOptionalHoliday = require('../../models/EmployeeOptionalHoliday');
const Company                = require('../../models/Company');
const Employee               = require('../../models/Employee');
const AppError               = require('../../utils/AppError');

// ─── List holidays ──────────────────────────────────────────────────────────
const listHolidays = async (companyId, { year, location, type, isOptional } = {}) => {
  const filter = { company_id: companyId, isActive: true };
  if (year)       filter.year = Number(year);
  if (location)   filter.location_id = location;
  if (type)       filter.type = type;
  if (isOptional !== undefined) filter.isOptional = isOptional === 'true' || isOptional === true;

  return PublicHoliday.find(filter)
    .populate('location_id', 'name')
    .sort({ date: 1 })
    .lean();
};

// ─── Get one ────────────────────────────────────────────────────────────────
const getHoliday = async (companyId, id) => {
  const doc = await PublicHoliday.findOne({ _id: id, company_id: companyId })
    .populate('location_id', 'name')
    .lean();
  if (!doc) throw new AppError('Holiday not found.', 404);
  return doc;
};

// ─── Normalize date to UTC noon (prevents timezone date-shift) ──────────────
const toNoonUTC = (d) => {
  const dt = new Date(d);
  return new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate(), 12, 0, 0));
};

// ─── Create ─────────────────────────────────────────────────────────────────
const createHoliday = async (companyId, body) => {
  body.date = toNoonUTC(body.date);
  const doc = await PublicHoliday.create({
    ...body,
    company_id: companyId,
    year: body.date.getUTCFullYear(),
  });
  return doc.toObject();
};

// ─── Bulk create (for import) ───────────────────────────────────────────────
const bulkCreateHolidays = async (companyId, holidays) => {
  const docs = holidays.map((h) => {
    const date = toNoonUTC(h.date);
    return {
      ...h,
      date,
      company_id: companyId,
      year: date.getUTCFullYear(),
      source: h.source || 'imported',
    };
  });

  // Use ordered:false so dupes are skipped
  const result = await PublicHoliday.insertMany(docs, { ordered: false }).catch((err) => {
    if (err.code === 11000) return err.insertedDocs || [];
    throw err;
  });
  return Array.isArray(result) ? result : [result];
};

// ─── Update ─────────────────────────────────────────────────────────────────
const updateHoliday = async (companyId, id, body) => {
  const doc = await PublicHoliday.findOne({ _id: id, company_id: companyId });
  if (!doc) throw new AppError('Holiday not found.', 404);

  if (body.date) {
    body.date = toNoonUTC(body.date);
    body.year = body.date.getUTCFullYear();
  }
  Object.assign(doc, body);
  await doc.save();
  return doc.toObject();
};

// ─── Delete ─────────────────────────────────────────────────────────────────
const deleteHoliday = async (companyId, id) => {
  const doc = await PublicHoliday.findOne({ _id: id, company_id: companyId });
  if (!doc) throw new AppError('Holiday not found.', 404);

  // Remove any optional holiday picks for this holiday
  await EmployeeOptionalHoliday.deleteMany({ holiday_id: id });
  await PublicHoliday.deleteOne({ _id: id });
};

// ─── Import from Nager.Date API ─────────────────────────────────────────────
const GOOGLE_HOLIDAY_CALENDARS = {
  IN: 'en.indian#holiday@group.v.calendar.google.com',
  GB: 'en.uk#holiday@group.v.calendar.google.com',
};

const fetchGoogleHolidays = async (countryCode, year) => {
  const calendarId = GOOGLE_HOLIDAY_CALENDARS[countryCode];
  const key = process.env.GOOGLE_CALENDAR_API_KEY;
  if (!calendarId || !key) {
    throw new AppError(`No holiday data available for ${countryCode}. Please add holidays manually.`, 404);
  }
  const params = new URLSearchParams({
    key, singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
    timeMin: `${year}-01-01T00:00:00Z`, timeMax: `${Number(year) + 1}-01-01T00:00:00Z`,
  });
  const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`);
  if (!response.ok) throw new AppError(`Failed to fetch holidays for ${countryCode}/${year}.`, 502);

  const { items = [] } = await response.json();
  return items.map((e) => ({
    name: e.summary,
    date: e.start.date,
    type: (e.description || '').startsWith('Public holiday') ? 'national' : 'optional',
    isOptional: false,
    source: 'imported',
    description: null,
  }));
};

const fetchNagerHolidays = async (countryCode, year) => {
  const url = `https://date.nager.at/api/v3/PublicHolidays/${year}/${countryCode}`;
  const response = await fetch(url);
  if (response.status === 204) return fetchGoogleHolidays(countryCode, year);
  if (response.status === 404) {
    throw new AppError('Country code not recognised. Use a 2-letter code, e.g. GB for the UK.', 404);
  }
  if (!response.ok) throw new AppError(`Failed to fetch holidays for ${countryCode}/${year}.`, 502);

  const data = await response.json();
  return data.map((h) => ({
    name: h.localName || h.name,
    date: h.date,
    type: h.global ? 'national' : 'regional',
    isOptional: false,
    source: 'imported',
    description: h.name !== h.localName ? h.name : null,
  }));
};

// ─── Optional holiday pick ──────────────────────────────────────────────────
const pickOptionalHoliday = async (companyId, employeeId, holidayId) => {
  const employee = await Employee.findOne({ _id: employeeId, company_id: companyId }).lean();
  if (!employee) throw new AppError('Employee not found.', 404);

  const holiday = await PublicHoliday.findOne({ _id: holidayId, company_id: companyId, isOptional: true, isActive: true }).lean();
  if (!holiday) throw new AppError('Optional holiday not found.', 404);

  // Check limit
  const company = await Company.findById(companyId).lean();
  const limit = company.settings?.leave?.optionalHolidayCount ?? 2;
  const picked = await EmployeeOptionalHoliday.countDocuments({
    employee_id: employeeId,
    year: holiday.year,
  });
  if (picked >= limit) {
    throw new AppError(`You can only pick ${limit} optional holidays per year.`, 400);
  }

  const doc = await EmployeeOptionalHoliday.create({
    company_id: companyId,
    employee_id: employeeId,
    holiday_id: holidayId,
    year: holiday.year,
  });
  return doc.toObject();
};

// ─── Optional holiday unpick ────────────────────────────────────────────────
const unpickOptionalHoliday = async (companyId, employeeId, holidayId) => {
  const result = await EmployeeOptionalHoliday.deleteOne({
    company_id: companyId,
    employee_id: employeeId,
    holiday_id: holidayId,
  });
  if (result.deletedCount === 0) throw new AppError('Optional holiday pick not found.', 404);
};

// ─── Get employee's picked optional holidays ────────────────────────────────
const getEmployeeOptionalHolidays = async (companyId, employeeId, year) => {
  const filter = { company_id: companyId, employee_id: employeeId };
  if (year) filter.year = Number(year);

  return EmployeeOptionalHoliday.find(filter)
    .populate('holiday_id', 'name date type')
    .lean();
};

module.exports = {
  listHolidays,
  getHoliday,
  createHoliday,
  bulkCreateHolidays,
  updateHoliday,
  deleteHoliday,
  fetchNagerHolidays,
  pickOptionalHoliday,
  unpickOptionalHoliday,
  getEmployeeOptionalHolidays,
};
