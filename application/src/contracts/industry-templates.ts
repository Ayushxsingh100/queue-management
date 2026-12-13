export const industryTemplates = [
  {id:'salon',name:'Salon',service:'Styling',operator:'Stylist',queue:'balanced',instructions:'Check in at the styling desk.'},
  {id:'barbershop',name:'Barbershop',service:'Haircut',operator:'Barber',queue:'fcfs',instructions:'Check in to see your waiting token.'},
  {id:'clinic',name:'Clinic',service:'Consultation',operator:'Clinician',queue:'appointment-priority',instructions:'Check in at reception for scheduling. Staff determine clinical priority.'},
  {id:'dental',name:'Dental clinic',service:'Dental appointment',operator:'Dentist',queue:'appointment-priority',instructions:'Check in at reception for scheduling. Staff determine clinical priority.'},
  {id:'diagnostics',name:'Diagnostic centre',service:'Testing appointment',operator:'Collection desk',queue:'balanced',instructions:'Ask reception which counter handles your appointment.'},
  {id:'physiotherapy',name:'Physiotherapy centre',service:'Session',operator:'Physiotherapist',queue:'appointment-priority',instructions:'Check in at reception for your scheduled session.'},
  {id:'fitness',name:'Fitness studio',service:'Session',operator:'Trainer',queue:'appointment-priority',instructions:'Check in before your scheduled session.'},
  {id:'automotive',name:'Automobile service centre',service:'Vehicle service',operator:'Technician',queue:'balanced',instructions:'Check in with the service adviser.'},
  {id:'repair',name:'Repair centre',service:'Repair intake',operator:'Technician',queue:'fcfs',instructions:'Check in at the intake desk.'},
  {id:'consultant',name:'Consultant',service:'Consultation',operator:'Consultant',queue:'appointment-priority',instructions:'Check in before the scheduled consultation.'},
  {id:'general',name:'General service business',service:'Service',operator:'Team member',queue:'balanced',instructions:'Check in at reception when you arrive.'},
] as const
export const industryTemplateIds=industryTemplates.map(item=>item.id)
