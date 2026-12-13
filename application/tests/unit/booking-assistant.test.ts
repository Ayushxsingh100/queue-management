import { expect,it } from 'vitest'
import { businessDate, matchBookingNames, parseBookingRequest, timePreferenceDistance } from '../../src/domain/booking-assistant'
const now=Date.UTC(2026,11,13,20)
const zone='Asia/Kolkata'

it('understands English, uses the business date and computes an exact time preference',()=>{
  expect(businessDate(now,zone)).toBe('2026-12-14')
  expect(parseBookingRequest('Book a haircut with Rahul tomorrow at 11 AM',zone,now))
    .toMatchObject({intent:'booking',date:'2026-12-15',preference:{minute:660}})
  expect(parseBookingRequest('Is there a dental appointment available on Monday afternoon?',zone,now))
    .toMatchObject({intent:'availability',date:'2026-12-14',preference:{period:'afternoon'}})
  expect(timePreferenceDistance(Date.UTC(2026,11,15,5,30),zone,{minute:660})).toBe(0)
})
it('supports Hindi and Hinglish, requests a date for kal and validates civil dates',()=>{
  expect(parseBookingRequest('मुझे कल सुबह १० बजे अपॉइंटमेंट चाहिए।',zone,now))
    .toMatchObject({intent:'booking',dateIssue:'ambiguous',preference:{minute:600}})
  expect(parseBookingRequest('Kal shaam 5 baje haircut book karna hai.',zone,now))
    .toMatchObject({intent:'booking',dateIssue:'ambiguous',preference:{minute:1020}})
  expect(parseBookingRequest('Aaj doctor available hain?',zone,now)).toMatchObject({intent:'availability',date:'2026-12-14'})
  expect(parseBookingRequest('Meri appointment Friday ko shift kar do.',zone,now)).toMatchObject({intent:'reschedule',date:'2026-12-18'})
  expect(parseBookingRequest('Book 2027-02-29',zone,now)).toMatchObject({dateIssue:'invalid'})
  expect(parseBookingRequest('cancel yesterday',zone,now)).toMatchObject({intent:'cancel',dateIssue:'past'})
})
it('returns bounded and potentially ambiguous catalog matches rather than creating identifiers',()=>{
  const rows=[{name:'Dental exam'},{name:'Dental cleaning'},{name:'Haircut',aliases:['bal katwana']}]
  expect(matchBookingNames('find dentist tomorrow',rows,'service')).toEqual(rows.slice(0,2))
  expect(matchBookingNames('bal katwana aaj',rows,'service')).toEqual(rows.slice(2))
  expect(matchBookingNames('hairct today',rows,'service')).toEqual(rows.slice(2))
  expect(parseBookingRequest('x'.repeat(241),zone,now)).toEqual({issue:'length'})
  expect(parseBookingRequest('bonjour comment allez vous',zone,now)).toEqual({issue:'unsupported'})
  expect(parseBookingRequest('<script>alert(1)</script>',zone,now)).toEqual({issue:'unsupported'})
})
