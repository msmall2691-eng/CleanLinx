/* Hand-authored demo world: one cleaning company, 3 hosts, 8 doors, 3 cleaners.
   Bookings are authored (not random) so the hard cases always show up. */

export const TODAY = '2026-11-14';

export const CLEANERS = [
  { id: 'rosa',   name: 'Rosa M.',   dayStart: '09:00', dayEnd: '17:00', travelMinutes: 30 },
  { id: 'jen',    name: 'Jen K.',    dayStart: '08:00', dayEnd: '16:00', travelMinutes: 25 },
  { id: 'dmitri', name: 'Dmitri V.', dayStart: '10:00', dayEnd: '18:00', travelMinutes: 40 },
];

export const PROPERTIES = [
  { id: 'p1', name: 'Seaside Flat A', hostName: 'Dana R.',        platform: 'Airbnb', cleanerId: 'rosa',   cleanMinutes: 120, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T08:40:00Z', fetchFailures: 0,
    bookings: [['2026-11-12','2026-11-16'],['2026-11-16','2026-11-21'],['2026-11-21','2026-11-25'],['2026-11-29','2026-12-03']] },

  { id: 'p2', name: 'Seaside Flat B', hostName: 'Dana R.',        platform: 'Airbnb', cleanerId: 'rosa',   cleanMinutes: 120, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T08:40:00Z', fetchFailures: 0,
    bookings: [['2026-11-17','2026-11-21'],['2026-11-21','2026-11-26']] },

  { id: 'p3', name: 'Dune Cottage',   hostName: 'Dana R.',        platform: 'Airbnb', cleanerId: 'jen',    cleanMinutes: 180, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T06:10:00Z', fetchFailures: 0,
    bookings: [['2026-11-11','2026-11-15'],['2026-11-18','2026-11-22'],['2026-11-22','2026-11-27']] },

  { id: 'p4', name: 'Pier House',     hostName: 'Marcus T.',      platform: 'Vrbo',   cleanerId: 'rosa',   cleanMinutes: 150, checkoutTime: '10:00', checkinTime: '16:00', lastFetched: '2026-11-14T07:55:00Z', fetchFailures: 0,
    bookings: [['2026-11-18','2026-11-21'],['2026-11-21','2026-11-23'],['2026-11-23','2026-11-26'],['2026-11-26','2026-11-29']] },

  { id: 'p5', name: 'The Annex',      hostName: 'Marcus T.',      platform: 'Airbnb', cleanerId: 'jen',    cleanMinutes: 90,  checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T08:40:00Z', fetchFailures: 0,
    bookings: [['2026-11-13','2026-11-15'],['2026-11-15','2026-11-19'],['2026-11-21','2026-11-24']] },

  { id: 'p6', name: 'Willow 1',       hostName: 'Willow Lane LLC', platform: 'Airbnb', cleanerId: 'rosa',   cleanMinutes: 120, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T08:40:00Z', fetchFailures: 0,
    bookings: [['2026-11-16','2026-11-21'],['2026-11-21','2026-11-27']] },

  { id: 'p7', name: 'Willow 2',       hostName: 'Willow Lane LLC', platform: 'Airbnb', cleanerId: 'dmitri', cleanMinutes: 120, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-14T08:40:00Z', fetchFailures: 0,
    bookings: [['2026-11-14','2026-11-18'],['2026-11-22','2026-11-25'],['2026-11-25','2026-11-28']] },

  // Dead feed: 4 consecutive fetch failures. Calendar still *looks* fine.
  { id: 'p8', name: 'Willow 3',       hostName: 'Willow Lane LLC', platform: 'Airbnb', cleanerId: 'dmitri', cleanMinutes: 150, checkoutTime: '11:00', checkinTime: '15:00', lastFetched: '2026-11-12T21:05:00Z', fetchFailures: 4,
    bookings: [['2026-11-15','2026-11-19'],['2026-11-23','2026-11-26'],['2026-11-26','2026-11-30']],
    blocks:   [['2026-11-19','2026-11-23']] },  // owner block lands on checkout day
];

/* UIDs seen on the previous poll. The 2026-11-28 Seaside Flat B stay is in here
   but not in the feed any more => cancelled. */
export const PREV_UIDS = new Set([
  'p1-1@airbnb.com','p1-2@airbnb.com','p1-3@airbnb.com','p1-4@airbnb.com',
  'p2-1@airbnb.com','p2-2@airbnb.com','p2-ghost@airbnb.com',
  'p3-1@airbnb.com','p3-2@airbnb.com','p3-3@airbnb.com',
  'p4-1@vrbo.com','p4-2@vrbo.com','p4-3@vrbo.com','p4-4@vrbo.com',
  'p5-1@airbnb.com','p5-2@airbnb.com','p5-3@airbnb.com',
  'p6-1@airbnb.com','p6-2@airbnb.com',
  'p7-1@airbnb.com','p7-2@airbnb.com','p7-3@airbnb.com',
  'p8-1@airbnb.com','p8-2@airbnb.com','p8-3@airbnb.com','p8-blk-1@airbnb.com',
]);

export const CANCELLED_NOTE = {
  uid: 'p2-ghost@airbnb.com', propertyId: 'p2', property: 'Seaside Flat B',
  wasFirstNight: '2026-11-28', wasCheckout: '2026-12-01',
};

/* Emit a feed that looks like the real thing: folded lines, exclusive DTEND,
   SUMMARY:Reserved, no guest name, phone last-4 in the description. */
export function buildIcs(prop) {
  const z = (d) => d.replace(/-/g, '');
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//' + prop.platform + '//Hosting Calendar 0.8.8//EN', 'CALSCALE:GREGORIAN'];
  prop.bookings.forEach(([a, b], i) => {
    L.push('BEGIN:VEVENT', `DTSTART;VALUE=DATE:${z(a)}`, `DTEND;VALUE=DATE:${z(b)}`,
      `UID:${prop.id}-${i + 1}@${prop.platform.toLowerCase()}.com`,
      'SUMMARY:Reserved',
      // Long line, folded exactly the way the real exports fold them.
      `DESCRIPTION:Reservation URL: https://www.${prop.platform.toLowerCase()}.com/hos\r\n ting/reservations/details/HM${prop.id.toUpperCase()}${i + 1}XQ\\nPhone Number (Last 4 Dig\r\n its): ${1000 + i * 7}`,
      'END:VEVENT');
  });
  (prop.blocks || []).forEach(([a, b], i) => {
    L.push('BEGIN:VEVENT', `DTSTART;VALUE=DATE:${z(a)}`, `DTEND;VALUE=DATE:${z(b)}`,
      `UID:${prop.id}-blk-${i + 1}@${prop.platform.toLowerCase()}.com`,
      `SUMMARY:${prop.platform} (Not available)`, 'END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}
