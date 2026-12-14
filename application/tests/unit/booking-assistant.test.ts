import { expect,it } from 'vitest'
import {
  businessDate,
  extractCustomerDetails,
  matchBookingNames,
  parseBookingRequest,
  recommendServices,
  timePreferenceDistance,
} from '../../src/domain/booking-assistant'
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

it('extracts customer details without inventing fields and provides safe deterministic recommendations', () => {
  expect(extractCustomerDetails('Book haircut my name is Priya Sharma phone 9876543210 note: prefers quiet chair')).toEqual({
    customerName: 'Priya Sharma',
    contact: '9876543210',
    notes: 'prefers quiet chair',
  })
  expect(extractCustomerDetails('mera naam Rohan hai email rohan@example.invalid book tomorrow')).toEqual({
    customerName: 'Rohan',
    contact: 'rohan@example.invalid',
  })
  const catalog = [
    { id: 's1', name: 'Express Haircut', description: 'Quick precision trim', categoryName: 'Hair', aliases: ['trim'], durationMinutes: 20, priceMinor: 30000, currency: 'INR' },
    { id: 's2', name: 'Full Spa Session', description: 'Deep relaxation treatment', categoryName: 'Wellness', aliases: ['spa'], durationMinutes: 90, priceMinor: 250000, currency: 'INR' },
  ]
  const rec = recommendServices('recommend quick trim under 500 within 30 min', catalog)
  expect(rec.medicalSafetyBlocked).toBe(false)
  expect(rec.recommendations[0]?.service.id).toBe('s1')
  expect(rec.recommendations.some(r => r.service.id === 's2')).toBe(false)

  const medical = recommendServices('recommend treatment to diagnose fever and chest pain', catalog)
  expect(medical.medicalSafetyBlocked).toBe(true)
  expect(medical.recommendations).toEqual([])

  expect(parseBookingRequest('What is the late arrival policy and phone contact?', zone, now)).toMatchObject({ intent: 'policy' })
})
