'use strict';
// The words that go to a customer with a quotation: the email, the WhatsApp message that asks them to check it,
// and the WhatsApp message that sends the quotation itself.
// Always English; staff can change them before sending.
const dates = require('./dates');
const { fmt } = require('./money');

const hello = (deal) => [deal.salutation, deal.contact].filter(Boolean).join(' ');
const eventDay = (deal) => (deal.event_date ? dates.display(deal.event_date) : (deal.event_date_text || ''));

function quoteEmail(q, link, user, settings) {
  const deal = q.deal;
  const day = eventDay(deal);
  const facts = [
    ['Quotation No.', q.displayNumber],
    ['Event Date', day],
    ['Venue', deal.setting === 'instore' ? deal.venue || 'Dury Dury, Alor Store' : deal.venue],
    ['Number of Guests', q.pax ? `${q.pax} pax` : ''],
    ['Total', `RM ${fmt(q.total)}`],
    ['Valid Until', dates.display(q.valid_until)],
  ].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  return {
    subject: `Quotation ${q.displayNumber} | Durian Buffet${day ? ` on ${day}` : ''} | Dury Dury`,
    body: [
      `Dear ${hello(deal) || 'Sir/Madam'},`, '',
      'Thank you for considering Dury Dury for your event. Our quotation is attached to this email as a PDF. Here is a quick summary:', '',
      ...facts, '',
      'If the attachment does not open, you can view the same quotation here:', link, '',
      'If you would like to change the menu, number of guests or date, just reply to this email and we will be happy to revise the quotation for you.', '',
      `To confirm your booking, please reply to this email by ${dates.display(q.valid_until)}. We will then guide you through the next steps.`, '',
      'We look forward to serving you and your guests.', '',
      'Best regards,', user.name, 'Dury Dury', ...[settings.company_phone, settings.company_website].filter(Boolean),
    ].join('\n'),
  };
}

function quoteNotice(q, address, user) {
  const day = eventDay(q.deal);
  return [
    `Hi ${hello(q.deal) || 'there'}, this is ${user.name} from Dury Dury.`, '',
    `We have just emailed quotation ${q.displayNumber} for your durian buffet${day ? ` on ${day}` : ''} to ${address}.`, '',
    'Could you please check your inbox? If you do not see it, please look in your Spam or Junk folder, or let us know and we will send it again.', '',
    'Once you have received it, a quick reply here would be much appreciated. Thank you!',
  ].join('\n');
}

function quoteWhatsapp(q, link, user) {
  const day = eventDay(q.deal);
  return [
    `Hi ${hello(q.deal) || 'there'}, this is ${user.name} from Dury Dury. Thank you for your enquiry!`, '',
    `Here is quotation ${q.displayNumber} for your durian buffet${day ? ` on ${day}` : ''}${q.pax ? ` (${q.pax} pax)` : ''}:`,
    link, '',
    `Total: RM ${fmt(q.total)}`,
    `Valid until: ${dates.display(q.valid_until)}`, '',
    'Could you please open it and reply here once you have received it? If you would like to change anything, just let us know. Thank you!',
  ].join('\n');
}

module.exports = { quoteEmail, quoteNotice, quoteWhatsapp };
