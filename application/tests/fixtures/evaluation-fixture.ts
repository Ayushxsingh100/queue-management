import { createHash } from 'node:crypto'

const b64sha = (value: string) =>
  createHash('sha256').update(value).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function buildEvaluationFixtureStatements(
  now = Date.UTC(2027, 0, 4, 9, 0, 0),
  keys: { bookingDigest?: string; walkinDigest?: string } = {},
): string[] {
  const biz = 'biz-eval-studio'
  const day = new Date(now).toISOString().slice(0, 10)
  const tomorrowDay = new Date(now + 86_400_000).toISOString().slice(0, 10)
  const week = JSON.stringify([1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, startMinute: 540, endMinute: 1080 })))
  const bookingGuestDigest = keys.bookingDigest ?? b64sha('SyntheticEvalBookingKeyPlaceholder000000001')
  const walkinGuestDigest = keys.walkinDigest ?? b64sha('SyntheticEvalWalkinKeyPlaceholder0000000002')
  const profileJson = JSON.stringify({
    name: 'Horizon Styling Studio (Synthetic Demo)',
    category: 'Salon & Grooming',
    description: 'Non-regulated synthetic evaluation fixture workspace.',
    highlights: ['Synthetic booking demo', 'Hybrid queue tracking', 'Closed local evaluation'],
    email: 'studio@synthetic-eval.invalid',
    phone: '+91-00000-00000',
    address: 'Plot 10, Synthetic Sector, Demo City',
    website: 'https://synthetic-eval.invalid',
    social: 'https://synthetic-eval.invalid/social',
    timezone: 'Asia/Kolkata',
    region: 'IN',
    colour: '#185c40',
    layout: 'standard',
    theme: 'classic',
    operatingStatus: 'open',
    publishContact: true,
  })

  return [
    `INSERT INTO businesses VALUES('${biz}','synthetic-eval-studio','active')`,
    `INSERT INTO business_profiles VALUES('${biz}','${profileJson.replaceAll("'", "''")}',1,1,${now})`,
    `INSERT INTO branches(business_id,id,display_name) VALUES('${biz}','eval-main','Main Studio')`,
    `INSERT OR IGNORE INTO operation_branches(business_id,id,time_zone,active) VALUES('${biz}','eval-main','Asia/Kolkata',1)`,
    `INSERT OR IGNORE INTO operation_defaults(business_id,branch_id) VALUES('${biz}','eval-main')`,
    `INSERT INTO users(id,status) VALUES
      ('eval-owner','active'),
      ('eval-admin','active'),
      ('eval-reception','active'),
      ('eval-staff-user-1','active'),
      ('eval-staff-user-2','active')`,
    `INSERT INTO account_profiles(user_id,login_name,user_handle,created_at,recovery_epoch) VALUES
      ('eval-owner','synthetic-eval-owner','eval-handle-owner',${now},0),
      ('eval-admin','synthetic-eval-admin','eval-handle-admin',${now},0),
      ('eval-reception','synthetic-eval-reception','eval-handle-reception',${now},0),
      ('eval-staff-user-1','synthetic-eval-stylist-1','eval-handle-staff1',${now},0),
      ('eval-staff-user-2','synthetic-eval-stylist-2','eval-handle-staff2',${now},0)`,
    `INSERT INTO roles(business_id,id,name) VALUES
      ('${biz}','owner','Owner'),
      ('${biz}','administrator','Administrator'),
      ('${biz}','branch-administrator','Branch Administrator'),
      ('${biz}','receptionist','Receptionist'),
      ('${biz}','staff','Staff')`,
    `INSERT INTO memberships(business_id,user_id,role_id,status) VALUES
      ('${biz}','eval-owner','owner','active'),
      ('${biz}','eval-admin','administrator','active'),
      ('${biz}','eval-reception','receptionist','active'),
      ('${biz}','eval-staff-user-1','staff','active'),
      ('${biz}','eval-staff-user-2','staff','active')`,
    `INSERT INTO branch_grants(business_id,branch_id,user_id,role_id) VALUES
      ('${biz}','eval-main','eval-reception','receptionist'),
      ('${biz}','eval-main','eval-staff-user-1','staff'),
      ('${biz}','eval-main','eval-staff-user-2','staff')`,
    `INSERT INTO operation_staff(business_id,id,name,designation,bio,skills,specialisations,active,daily_booking_limit,daily_token_limit) VALUES
      ('${biz}','eval-staff-1','Aarav Synthetic','Senior Stylist','Synthetic evaluation stylist profile','["haircut","styling"]','["classic"]',1,12,20),
      ('${biz}','eval-staff-2','Meera Synthetic','Express Specialist','Synthetic express lane specialist','["express","haircut"]','["express"]',1,12,20)`,
    `INSERT INTO operation_services(business_id,id,name,description,mode,duration_minutes,before_minutes,after_minutes,
      price_minor,currency,notice_minutes,advance_minutes,instructions,questions,active,queue_priority) VALUES
      ('${biz}','svc-eval-haircut','Synthetic Signature Cut','Standard synthetic 30m haircut','hybrid',30,5,5,50000,'INR',0,43200,'Arrive 10m early','[]',1,1),
      ('${biz}','svc-eval-styling','Synthetic Session Styling','Scheduled styling appointment','appointment',45,5,5,80000,'INR',0,43200,'Bring reference look','[]',1,0),
      ('${biz}','svc-eval-express','Synthetic Express Trim','Walk-in friendly quick trim','walk-in',15,0,0,25000,'INR',0,43200,'','[]',1,2)`,
    `INSERT INTO operation_staff_branches VALUES
      ('${biz}','eval-staff-1','eval-main'),
      ('${biz}','eval-staff-2','eval-main')`,
    `INSERT INTO operation_service_staff VALUES
      ('${biz}','svc-eval-haircut','eval-staff-1'),
      ('${biz}','svc-eval-haircut','eval-staff-2'),
      ('${biz}','svc-eval-styling','eval-staff-1'),
      ('${biz}','svc-eval-express','eval-staff-2')`,
    `INSERT INTO operation_service_branches VALUES
      ('${biz}','svc-eval-haircut','eval-main'),
      ('${biz}','svc-eval-styling','eval-main'),
      ('${biz}','svc-eval-express','eval-main')`,
    `INSERT INTO operation_calendars(business_id,id,scope,branch_id,staff_id,week,overrides,blocked) VALUES
      ('${biz}','cal-eval-biz','business',NULL,NULL,'${week}','[]','[]'),
      ('${biz}','cal-eval-branch','branch','eval-main',NULL,'${week}','[]','[]'),
      ('${biz}','cal-eval-st1','staff',NULL,'eval-staff-1','${week}','[]','[]'),
      ('${biz}','cal-eval-st2','staff',NULL,'eval-staff-2','${week}','[]','[]')`,
    `INSERT INTO service_calendars(business_id,service_id,time_zone,weekly_json,overrides_json,updated_by,updated_at) VALUES
      ('${biz}','svc-eval-haircut','Asia/Kolkata','${week}','[]','eval-owner',${now})`,
    `INSERT INTO queue_lanes(business_id,id,branch_id,service_id,staff_id,name,status,mode,daily_limit,epoch) VALUES
      ('${biz}','lane-eval-main','eval-main',NULL,NULL,'Main Styling Queue','open','balanced',64,'epoch-eval-main'),
      ('${biz}','lane-eval-express','eval-main','svc-eval-express',NULL,'Express Queue','open','fcfs',40,'epoch-eval-express')`,
    `INSERT INTO queue_lane_policies(business_id,lane_id,arrival_minutes,early_minutes,late_minutes,fairness_minutes,burst_limit,weekly_hours,late_policy) VALUES
      ('${biz}','lane-eval-main',30,15,15,20,3,'${week}','allow-grace'),
      ('${biz}','lane-eval-express',20,10,10,15,4,'${week}','allow-grace')`,
    `INSERT INTO queue_waiting_displays(business_id,lane_id,enabled,announcement,instructions,delay_minutes,branding_json) VALUES
      ('${biz}','lane-eval-main',1,'Synthetic board active','Check in 10 minutes prior.',NULL,'{"headline":"Horizon Synthetic Waiting Board"}')`,
    `INSERT INTO finance_service_policy(business_id,service_id,mode,advance_minor) VALUES
      ('${biz}','svc-eval-haircut','pay-at-business',0),
      ('${biz}','svc-eval-styling','advance',20000),
      ('${biz}','svc-eval-express','pay-at-business',0)`,
    `INSERT INTO booking_series(business_id,id,branch_id,rule,request_key,fingerprint,created_at) VALUES
      ('${biz}','series-eval-1','eval-main','weekly','seed-series-eval-1','seed-series-eval-fp-1',${now})`,
    `INSERT INTO appointments(business_id,id,branch_id,service_id,staff_id,starts_at,ends_at,occupied_from,occupied_to,
      local_day,status,customer_name,contact,notes,answers_json,guest_digest,created_at) VALUES
      ('${biz}','appt-eval-1','eval-main','svc-eval-haircut','eval-staff-1',${now + 15 * 60_000},${now + 45 * 60_000},${now + 10 * 60_000},${now + 50 * 60_000},'${day}','confirmed','Rohan Synthetic','rohan@synthetic-eval.invalid','Synthetic confirmed booking','[]','${bookingGuestDigest}',${now}),
      ('${biz}','appt-eval-s1','eval-main','svc-eval-styling','eval-staff-1',${now + 120 * 60_000},${now + 165 * 60_000},${now + 115 * 60_000},${now + 170 * 60_000},'${day}','confirmed','Kiran Synthetic','kiran@synthetic-eval.invalid','Recurring synthetic session 1','[]','${b64sha('synthetic-eval-series-key-1')}',${now}),
      ('${biz}','appt-eval-s2','eval-main','svc-eval-styling','eval-staff-1',${now + 7 * 86_400_000 + 120 * 60_000},${now + 7 * 86_400_000 + 165 * 60_000},${now + 7 * 86_400_000 + 115 * 60_000},${now + 7 * 86_400_000 + 170 * 60_000},'${tomorrowDay}','confirmed','Kiran Synthetic','kiran@synthetic-eval.invalid','Recurring synthetic session 2','[]','${b64sha('synthetic-eval-series-key-2')}',${now}),
      ('${biz}','appt-eval-cancelled','eval-main','svc-eval-haircut','eval-staff-1',${now + 180 * 60_000},${now + 210 * 60_000},${now + 175 * 60_000},${now + 215 * 60_000},'${day}','confirmed','Neha Synthetic','neha@synthetic-eval.invalid','Cancelled waitlist trigger fixture','[]','${b64sha('synthetic-eval-cancelled-key')}',${now})`,
    `UPDATE appointments SET status='cancelled',version=version+1 WHERE business_id='${biz}' AND id='appt-eval-cancelled'`,
    `INSERT INTO booking_series_occurrences(business_id,series_id,appointment_id,ordinal) VALUES
      ('${biz}','series-eval-1','appt-eval-s1',1),
      ('${biz}','series-eval-1','appt-eval-s2',2)`,
    `INSERT INTO booking_waitlist(business_id,id,branch_id,service_id,guest_digest,customer_name,created_at) VALUES
      ('${biz}','wait-eval-1','eval-main','svc-eval-haircut','${b64sha('synthetic-eval-waitlist-key')}','Ananya Waitlist',${now})`,
    `INSERT INTO queue_entries(business_id,lane_id,id,branch_id,service_id,staff_id,appointment_id,source,status,token,local_day,customer_name,guest_digest,joined_at,version) VALUES
      ('${biz}','lane-eval-express','entry-eval-walkin-1','eval-main','svc-eval-express','eval-staff-2',NULL,'walk-in','waiting',1,'${day}','Dev Synthetic','${walkinGuestDigest}',${now},1)`,
    `INSERT INTO crm_customers(business_id,id,name,contact,notes,tags,communication_preference,archived,version,updated_at) VALUES
      ('${biz}','crm-eval-1','Rohan Synthetic','rohan@synthetic-eval.invalid','Synthetic CRM profile','["synthetic-vip"]','in-app',0,1,${now})`,
    `INSERT INTO communication_settings(business_id,upcoming_turn_threshold,followup_enabled,followup_delay_minutes,followup_message,updated_at) VALUES
      ('${biz}',2,1,60,'Thank you for visiting Horizon Synthetic Studio.',${now})`,
    `INSERT INTO communication_preferences(business_id,kind,visit_id,appointment_id,entry_id,enabled,changed_at) VALUES
      ('${biz}','appointment','appt-eval-1','appt-eval-1',NULL,1,${now}),
      ('${biz}','walk-in','entry-eval-walkin-1',NULL,'entry-eval-walkin-1',1,${now})`,
    `INSERT INTO appointment_job_policy(business_id,branch_id,mark_no_show,match_waitlist) VALUES
      ('${biz}','eval-main',1,1)`,
    `INSERT INTO local_system_job_grants(business_id,branch_id,capability,enabled) VALUES
      ('${biz}','eval-main','appointment-no-show',1),
      ('${biz}','eval-main','waitlist-match',1),
      ('${biz}','eval-main','upcoming-turn',1),
      ('${biz}','eval-main','customer-followup',1),
      ('${biz}','eval-main','notification-fanout',1),
      ('${biz}','eval-main','notification-dispatch',1),
      ('${biz}','eval-main','expired-record-maintenance',1)`,
  ]
}
