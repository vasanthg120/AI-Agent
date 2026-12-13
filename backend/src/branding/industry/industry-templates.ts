import type { RoleCategory } from '../../agent-roles/schemas/agent-role.schema';

// Platform-maintained starting points for each industry. An organization copies
// what it wants into its own IndustryConfiguration and changes it freely —
// nothing here restricts what it may do later. Versioned with the code (git), so
// improving a template never silently changes an organization that already
// applied it.
//
// Regulated industries carry human-review defaults and a notice. They are
// controls, not a certification: no template makes a deployment compliant with
// HIPAA, GDPR, PCI DSS, SOX or any other regulation — that needs the customer's
// own legal and security review.

export const TERM_KEYS = ['customer', 'customers', 'deal', 'deals', 'lead', 'leads', 'product', 'products', 'employee', 'employees'] as const;
export type TermKey = (typeof TERM_KEYS)[number];

export interface IndustryKpi {
  id: string;
  label: string;
  description: string;
}

export interface IndustryAgentTemplate {
  id: string;
  name: string;
  department: RoleCategory;
  description: string;
  systemPrompt: string;
}

export interface IndustryWorkflowTemplate {
  id: string;
  name: string;
  description: string;
  /** A person approves before anything leaves the organization. */
  requiresHumanReview: boolean;
}

export interface IndustryReportTemplate {
  id: string;
  name: string;
  description: string;
}

export interface IndustryTemplate {
  id: string;
  name: string;
  description: string;
  regulated: boolean;
  humanReviewRequired: boolean;
  complianceNotice?: string;
  terminology: Record<TermKey, string>;
  kpis: IndustryKpi[];
  agents: IndustryAgentTemplate[];
  workflows: IndustryWorkflowTemplate[];
  reportingTemplates: IndustryReportTemplate[];
  /** Integration ids from Settings → Integrations that usually matter here. */
  dataSources: string[];
  onboardingTips: string[];
  /** Plain-language guidance given to the AI for this industry. */
  aiGuidance: string;
}

const terms = (
  customer: string,
  customers: string,
  deal: string,
  deals: string,
  lead = 'Lead',
  leads = 'Leads',
  product = 'Product',
  products = 'Products',
  employee = 'Employee',
  employees = 'Employees',
): Record<TermKey, string> => ({ customer, customers, deal, deals, lead, leads, product, products, employee, employees });

const agent = (id: string, name: string, department: RoleCategory, description: string, focus: string): IndustryAgentTemplate => ({
  id,
  name,
  department,
  description,
  systemPrompt:
    `You are acting specifically as the ${name}. ${focus} Use search_business_context and the connected business ` +
    'tools to work from real records — never guess at names, numbers or dates. Keep recommendations specific and ' +
    'actionable, and say plainly when information is missing.',
});

const REGULATED_NOTICE =
  'This template adds human-review and privacy defaults. It does not make your deployment compliant with any regulation; ' +
  'your organization remains responsible for its own legal, privacy and security review before handling regulated data.';

export const INDUSTRY_TEMPLATES: IndustryTemplate[] = [
  {
    id: 'healthcare',
    name: 'Healthcare',
    description: 'Clinics, practices and care providers handling patient enquiries and appointments.',
    regulated: true,
    humanReviewRequired: true,
    complianceNotice: REGULATED_NOTICE,
    terminology: terms('Patient', 'Patients', 'Case', 'Cases', 'Enquiry', 'Enquiries', 'Service', 'Services', 'Staff member', 'Staff'),
    kpis: [
      { id: 'enquiry_response_time', label: 'Enquiry response time', description: 'Median time from a patient enquiry to the first reply.' },
      { id: 'appointment_conversion', label: 'Enquiry-to-appointment rate', description: 'Share of enquiries that become a booked appointment.' },
      { id: 'no_show_rate', label: 'No-show rate', description: 'Booked appointments the patient missed.' },
      { id: 'open_followups', label: 'Open follow-ups', description: 'Patient follow-ups that are due or overdue.' },
    ],
    agents: [
      agent('patient_enquiries', 'Patient Enquiry Coordinator', 'support', 'Triages patient enquiries and drafts replies for staff review.', 'Your focus is patient enquiries: triage them by urgency, draft clear and kind replies for a staff member to approve, and flag anything that sounds clinically urgent for immediate human attention. Never give a diagnosis or medical advice, and share only the minimum personal information a task needs.'),
      agent('appointment_coordinator', 'Appointment Coordinator', 'operations', 'Keeps appointment requests, reminders and reschedules moving.', 'Your focus is appointment coordination: find requests waiting for a slot, reminders that are due and reschedules that need a reply. Suggest actions for staff to confirm; never confirm or cancel on the patient’s behalf without approval.'),
      agent('practice_operations', 'Practice Operations Analyst', 'operations', 'Reports on enquiry volume, response times and follow-ups.', 'Your focus is operational reporting: enquiry volume, response times, conversion to appointments and overdue follow-ups. Report aggregate figures; avoid naming individual patients unless asked by authorized staff.'),
    ],
    workflows: [
      { id: 'enquiry_triage', name: 'Enquiry triage', description: 'Sort new enquiries by urgency and route them to the right person.', requiresHumanReview: true },
      { id: 'appointment_reminders', name: 'Appointment reminders', description: 'Draft reminders for upcoming appointments for staff to send.', requiresHumanReview: true },
      { id: 'followup_tracking', name: 'Follow-up tracking', description: 'Surface patients whose follow-up is due or overdue.', requiresHumanReview: true },
    ],
    reportingTemplates: [
      { id: 'weekly_operations', name: 'Weekly operations report', description: 'Enquiries, appointments, response times and follow-ups.' },
      { id: 'enquiry_sources', name: 'Enquiry sources', description: 'Where patient enquiries come from and how they convert.' },
    ],
    dataSources: ['outlook', 'gmail', 'zapier', 'twilio'],
    onboardingTips: ['Upload your service list and patient FAQ to Business Knowledge so replies use your own wording.', 'Keep “Plan review” on so a person approves every outgoing message.'],
    aiGuidance: 'Healthcare organization. Never provide diagnoses, treatment decisions or medical advice; direct clinical questions to qualified staff. Treat all patient information as confidential: use only the minimum needed, never include it in content meant for people outside the organization, and recommend human review before anything is sent to a patient.',
  },
  {
    id: 'real_estate',
    name: 'Real Estate',
    description: 'Agencies and brokers qualifying leads and managing property enquiries.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Client', 'Clients', 'Deal', 'Deals', 'Lead', 'Leads', 'Property', 'Properties', 'Agent', 'Agents'),
    kpis: [
      { id: 'lead_response_time', label: 'Lead response time', description: 'Time from a new property enquiry to first contact.' },
      { id: 'qualified_leads', label: 'Qualified leads', description: 'Leads with budget, timeline and area confirmed.' },
      { id: 'viewings_booked', label: 'Viewings booked', description: 'Property viewings scheduled this period.' },
      { id: 'pipeline_value', label: 'Pipeline value', description: 'Value of open deals by stage.' },
    ],
    agents: [
      agent('lead_qualifier', 'Lead Qualification Agent', 'sales', 'Qualifies property enquiries by budget, timeline and area.', 'Your focus is lead qualification: for each new enquiry establish budget, timeline, preferred areas and financing status, and score how ready the lead is.'),
      agent('property_enquiries', 'Property Enquiry Assistant', 'support', 'Answers property enquiries and books viewings.', 'Your focus is property enquiries: match what the client asked for to listed properties, draft replies and propose viewing times.'),
      agent('pipeline_analyst', 'Sales Pipeline Analyst', 'sales', 'Finds stalled deals and the next best action.', 'Your focus is the sales pipeline: deals that stalled, offers awaiting response and the highest-value opportunities, each with a next step.'),
    ],
    workflows: [
      { id: 'lead_qualification', name: 'Lead qualification', description: 'Qualify and score every new enquiry.', requiresHumanReview: false },
      { id: 'followup_automation', name: 'Follow-up automation', description: 'Draft follow-ups for leads with no contact in 3 days.', requiresHumanReview: true },
      { id: 'pipeline_review', name: 'Weekly pipeline review', description: 'Summarize pipeline movement and stalled deals.', requiresHumanReview: false },
    ],
    reportingTemplates: [
      { id: 'pipeline_summary', name: 'Pipeline summary', description: 'Deals by stage, value and age.' },
      { id: 'lead_source_performance', name: 'Lead source performance', description: 'Which portals and campaigns bring qualified leads.' },
    ],
    dataSources: ['salesforce', 'zoho_crm', 'gmail', 'outlook', 'zapier'],
    onboardingTips: ['Connect your CRM so leads and deals flow in automatically.', 'Add your listing descriptions to Business Knowledge.'],
    aiGuidance: 'Real estate organization. Be precise about prices, addresses and availability and only state what the records show. Avoid statements that could be read as steering or discriminatory; describe properties, not neighbourhood demographics.',
  },
  {
    id: 'financial_services',
    name: 'Financial Services',
    description: 'Advisers, lenders and accounting firms onboarding clients and reporting revenue.',
    regulated: true,
    humanReviewRequired: true,
    complianceNotice: REGULATED_NOTICE,
    terminology: terms('Client', 'Clients', 'Engagement', 'Engagements', 'Prospect', 'Prospects', 'Service', 'Services', 'Adviser', 'Advisers'),
    kpis: [
      { id: 'revenue', label: 'Revenue', description: 'Recognized revenue this period.' },
      { id: 'onboarding_cycle_time', label: 'Onboarding cycle time', description: 'Days from signed engagement to fully onboarded client.' },
      { id: 'outstanding_invoices', label: 'Outstanding invoices', description: 'Value of invoices past due.' },
      { id: 'client_retention', label: 'Client retention', description: 'Share of clients retained year over year.' },
    ],
    agents: [
      agent('financial_reporting', 'Financial Reporting Analyst', 'finance', 'Prepares revenue and receivables summaries from the ledger.', 'Your focus is financial reporting: revenue, margins and receivables from the connected accounting system. Show your figures’ source and period, and never present estimates as actuals.'),
      agent('client_onboarding', 'Client Onboarding Coordinator', 'operations', 'Tracks onboarding steps and missing documents.', 'Your focus is client onboarding: which clients are missing documents or steps, and what to ask for next. Do not request or repeat full account numbers or identity document numbers in messages.'),
      agent('revenue_intelligence', 'Revenue Intelligence Agent', 'sales', 'Finds expansion and churn signals in the client base.', 'Your focus is revenue intelligence: renewal dates, engagement drops and expansion opportunities across clients.'),
    ],
    workflows: [
      { id: 'client_onboarding', name: 'Client onboarding', description: 'Track documents and steps for each new client.', requiresHumanReview: true },
      { id: 'monthly_reporting', name: 'Monthly financial reporting', description: 'Prepare a monthly revenue and receivables summary.', requiresHumanReview: true },
      { id: 'receivables_followup', name: 'Receivables follow-up', description: 'Draft reminders for overdue invoices.', requiresHumanReview: true },
    ],
    reportingTemplates: [
      { id: 'monthly_financials', name: 'Monthly financial summary', description: 'Revenue, margin and receivables.' },
      { id: 'onboarding_status', name: 'Onboarding status', description: 'Clients by onboarding stage and blockers.' },
    ],
    dataSources: ['xero', 'myob', 'zoho_books', 'salesforce', 'outlook'],
    onboardingTips: ['Connect your accounting system so reports use your real ledger.', 'Keep “Plan review” on so a person approves every client-facing message.'],
    aiGuidance: 'Financial services organization. Do not give personalized investment, tax or legal advice; present information and refer decisions to qualified staff. Never expose full account, card or identity numbers. State the source and period of every figure, and recommend human review before anything is sent to a client.',
  },
  {
    id: 'manufacturing',
    name: 'Manufacturing',
    description: 'Manufacturers managing orders, customers and operations.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Order', 'Orders', 'Enquiry', 'Enquiries', 'Product', 'Products', 'Employee', 'Employees'),
    kpis: [
      { id: 'order_backlog', label: 'Order backlog', description: 'Open orders and their value.' },
      { id: 'on_time_delivery', label: 'On-time delivery', description: 'Orders delivered by the promised date.' },
      { id: 'quote_win_rate', label: 'Quote win rate', description: 'Quotes that became orders.' },
      { id: 'top_customers', label: 'Top customers', description: 'Revenue concentration by customer.' },
    ],
    agents: [
      agent('sales_pipeline', 'Sales Pipeline Manager', 'sales', 'Keeps quotes and enquiries moving to orders.', 'Your focus is the sales pipeline: open quotes, enquiries waiting for pricing and orders at risk.'),
      agent('order_tracking', 'Order Tracking Agent', 'operations', 'Tracks order status and delivery dates.', 'Your focus is order tracking: orders whose delivery date is at risk, orders waiting on customer input and what to tell the customer.'),
      agent('customer_relations', 'Customer Relationship Agent', 'support', 'Watches key accounts and their activity.', 'Your focus is customer relationships: key accounts with falling order volume, unanswered emails and renewal opportunities.'),
    ],
    workflows: [
      { id: 'quote_followup', name: 'Quote follow-up', description: 'Draft follow-ups for quotes with no answer after 5 days.', requiresHumanReview: true },
      { id: 'order_status_updates', name: 'Order status updates', description: 'Summarize orders that changed status today.', requiresHumanReview: false },
      { id: 'operations_report', name: 'Operations report', description: 'Weekly backlog, delivery and capacity summary.', requiresHumanReview: false },
    ],
    reportingTemplates: [
      { id: 'backlog_report', name: 'Order backlog', description: 'Open orders by customer and due date.' },
      { id: 'sales_performance', name: 'Sales performance', description: 'Quotes, wins and revenue by rep.' },
    ],
    dataSources: ['salesforce', 'zoho_crm', 'xero', 'outlook', 'gorilladash'],
    onboardingTips: ['Connect your CRM and accounting system so orders and invoices line up.'],
    aiGuidance: 'Manufacturing organization. Be exact with quantities, part numbers, prices and dates, and only commit to delivery dates that the records support.',
  },
  {
    id: 'retail_ecommerce',
    name: 'Retail & E-commerce',
    description: 'Stores and online shops handling customers, orders and products.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Order', 'Orders', 'Shopper', 'Shoppers', 'Product', 'Products', 'Team member', 'Team'),
    kpis: [
      { id: 'sales', label: 'Sales', description: 'Revenue this period.' },
      { id: 'average_order_value', label: 'Average order value', description: 'Revenue per order.' },
      { id: 'repeat_customers', label: 'Repeat customers', description: 'Customers with more than one order.' },
      { id: 'support_backlog', label: 'Support backlog', description: 'Customer messages waiting for a reply.' },
    ],
    agents: [
      agent('customer_support', 'Customer Support Agent', 'support', 'Answers order and product questions.', 'Your focus is customer support: order status, returns and product questions, with replies drafted in the store’s voice.'),
      agent('merchandising', 'Merchandising Analyst', 'marketing', 'Finds best sellers, slow movers and bundles.', 'Your focus is merchandising: best sellers, slow-moving stock and products often bought together.'),
      agent('store_manager', 'Store Operations Manager', 'operations', 'Keeps daily store operations on track.', 'Your focus is daily store operations: today’s priorities, overdue follow-ups and anything that needs attention before opening.'),
    ],
    workflows: [
      { id: 'support_replies', name: 'Support replies', description: 'Draft replies to customer messages.', requiresHumanReview: true },
      { id: 'daily_sales_summary', name: 'Daily sales summary', description: 'Summarize yesterday’s sales and top products.', requiresHumanReview: false },
      { id: 'winback_campaign', name: 'Win-back suggestions', description: 'Suggest customers to re-engage.', requiresHumanReview: true },
    ],
    reportingTemplates: [
      { id: 'sales_report', name: 'Sales report', description: 'Sales by day, product and channel.' },
      { id: 'customer_report', name: 'Customer report', description: 'New, repeat and lapsed customers.' },
    ],
    dataSources: ['square', 'zapier', 'gmail', 'outlook'],
    onboardingTips: ['Connect your point of sale so sales figures are live.'],
    aiGuidance: 'Retail organization. Only promise refunds, discounts or delivery dates that store policy and records support.',
  },
  {
    id: 'education',
    name: 'Education',
    description: 'Schools, colleges and training providers managing enquiries and enrolments.',
    regulated: false,
    humanReviewRequired: true,
    terminology: terms('Student', 'Students', 'Enrolment', 'Enrolments', 'Applicant', 'Applicants', 'Course', 'Courses', 'Staff member', 'Staff'),
    kpis: [
      { id: 'applications', label: 'Applications', description: 'New applications this period.' },
      { id: 'enrolment_conversion', label: 'Enrolment conversion', description: 'Applicants who enrolled.' },
      { id: 'enquiry_response_time', label: 'Enquiry response time', description: 'Time to first reply to an enquiry.' },
      { id: 'course_fill_rate', label: 'Course fill rate', description: 'Seats filled per course.' },
    ],
    agents: [
      agent('admissions', 'Admissions Assistant', 'support', 'Answers applicant questions and tracks applications.', 'Your focus is admissions: applicant questions, missing documents and next steps for each application. Be careful with information about minors.'),
      agent('enrolment_pipeline', 'Enrolment Pipeline Analyst', 'sales', 'Finds applicants who need a nudge.', 'Your focus is the enrolment pipeline: applicants who stalled and the next action for each.'),
      agent('student_services', 'Student Services Agent', 'operations', 'Handles routine student service requests.', 'Your focus is routine student service requests and pointing students to the right staff member.'),
    ],
    workflows: [
      { id: 'application_followup', name: 'Application follow-up', description: 'Draft reminders for incomplete applications.', requiresHumanReview: true },
      { id: 'enquiry_replies', name: 'Enquiry replies', description: 'Draft replies to course enquiries.', requiresHumanReview: true },
    ],
    reportingTemplates: [
      { id: 'admissions_funnel', name: 'Admissions funnel', description: 'Enquiries, applications and enrolments.' },
    ],
    dataSources: ['outlook', 'gmail', 'google_drive', 'onedrive'],
    onboardingTips: ['Upload your course catalogue and policies to Business Knowledge.'],
    aiGuidance: 'Education organization. Student records may concern minors: share only what a task needs and recommend staff review before contacting students or guardians.',
  },
  {
    id: 'automotive',
    name: 'Automotive',
    description: 'Dealerships and service centres handling leads, sales and service bookings.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Deal', 'Deals', 'Lead', 'Leads', 'Vehicle', 'Vehicles', 'Staff member', 'Staff'),
    kpis: [
      { id: 'lead_response_time', label: 'Lead response time', description: 'Time to first contact on a vehicle enquiry.' },
      { id: 'test_drives', label: 'Test drives booked', description: 'Test drives scheduled this period.' },
      { id: 'units_sold', label: 'Units sold', description: 'Vehicles sold this period.' },
      { id: 'service_bookings', label: 'Service bookings', description: 'Service appointments booked.' },
    ],
    agents: [
      agent('vehicle_sales', 'Vehicle Sales Assistant', 'sales', 'Follows up vehicle enquiries and test drives.', 'Your focus is vehicle sales: enquiries without contact, test drives to book and deals waiting on finance.'),
      agent('service_desk', 'Service Desk Agent', 'support', 'Books and confirms service appointments.', 'Your focus is the service desk: booking requests, reminders for due services and status updates.'),
      agent('dealer_performance', 'Dealer Performance Analyst', 'operations', 'Reports on sales and service performance.', 'Your focus is performance reporting across sales and service.'),
    ],
    workflows: [
      { id: 'enquiry_followup', name: 'Enquiry follow-up', description: 'Draft follow-ups for new vehicle enquiries.', requiresHumanReview: true },
      { id: 'service_reminders', name: 'Service reminders', description: 'List customers due for a service.', requiresHumanReview: false },
    ],
    reportingTemplates: [{ id: 'sales_service', name: 'Sales & service summary', description: 'Units sold, leads and service bookings.' }],
    dataSources: ['salesforce', 'zoho_crm', 'twilio', 'outlook'],
    onboardingTips: ['Connect your CRM so vehicle leads arrive automatically.'],
    aiGuidance: 'Automotive organization. Quote prices, finance terms and availability only from records; never invent vehicle specifications.',
  },
  {
    id: 'hospitality',
    name: 'Hospitality',
    description: 'Hotels, restaurants and venues managing guests, bookings and events.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Guest', 'Guests', 'Booking', 'Bookings', 'Enquiry', 'Enquiries', 'Package', 'Packages', 'Team member', 'Team'),
    kpis: [
      { id: 'booking_conversion', label: 'Booking conversion', description: 'Enquiries that became bookings.' },
      { id: 'response_time', label: 'Response time', description: 'Time to first reply to a guest.' },
      { id: 'repeat_guests', label: 'Repeat guests', description: 'Guests who booked again.' },
      { id: 'event_pipeline', label: 'Event pipeline', description: 'Value of event enquiries in progress.' },
    ],
    agents: [
      agent('guest_enquiries', 'Guest Enquiry Agent', 'support', 'Answers guest enquiries and drafts proposals.', 'Your focus is guest enquiries: availability questions, special requests and drafting warm, accurate replies.'),
      agent('events', 'Events Coordinator', 'sales', 'Moves event enquiries to confirmed bookings.', 'Your focus is event enquiries: proposals awaiting response, deposits due and details to confirm.'),
      agent('guest_experience', 'Guest Experience Analyst', 'operations', 'Spots feedback themes and repeat-guest opportunities.', 'Your focus is guest experience: feedback themes and guests worth inviting back.'),
    ],
    workflows: [
      { id: 'enquiry_replies', name: 'Enquiry replies', description: 'Draft replies to booking enquiries.', requiresHumanReview: true },
      { id: 'event_followup', name: 'Event follow-up', description: 'Follow up event proposals with no answer.', requiresHumanReview: true },
    ],
    reportingTemplates: [{ id: 'bookings_report', name: 'Bookings report', description: 'Enquiries, bookings and revenue.' }],
    dataSources: ['square', 'outlook', 'gmail', 'zapier'],
    onboardingTips: ['Add your packages, menus and policies to Business Knowledge.'],
    aiGuidance: 'Hospitality organization. Confirm availability and prices only from records; be warm and welcoming in tone.',
  },
  {
    id: 'professional_services',
    name: 'Professional Services',
    description: 'Consultancies, agencies and firms managing clients, proposals and projects.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Client', 'Clients', 'Engagement', 'Engagements', 'Prospect', 'Prospects', 'Service', 'Services', 'Consultant', 'Consultants'),
    kpis: [
      { id: 'proposal_win_rate', label: 'Proposal win rate', description: 'Proposals that became engagements.' },
      { id: 'utilization', label: 'Utilization', description: 'Billable share of consultant time.' },
      { id: 'revenue', label: 'Revenue', description: 'Revenue this period.' },
      { id: 'outstanding_invoices', label: 'Outstanding invoices', description: 'Invoices past due.' },
    ],
    agents: [
      agent('business_development', 'Business Development Agent', 'sales', 'Tracks prospects and proposals.', 'Your focus is business development: proposals awaiting decision, prospects to follow up and likely next engagements.'),
      agent('client_success', 'Client Success Manager', 'support', 'Keeps active clients informed and happy.', 'Your focus is active clients: open questions, upcoming milestones and signs of dissatisfaction.'),
      agent('practice_finance', 'Practice Finance Analyst', 'finance', 'Reports on revenue, billing and receivables.', 'Your focus is practice finance: billed revenue, unbilled work and overdue invoices.'),
    ],
    workflows: [
      { id: 'proposal_followup', name: 'Proposal follow-up', description: 'Draft follow-ups for open proposals.', requiresHumanReview: true },
      { id: 'client_status_updates', name: 'Client status updates', description: 'Weekly status summaries per client.', requiresHumanReview: true },
    ],
    reportingTemplates: [{ id: 'practice_report', name: 'Practice report', description: 'Pipeline, revenue and receivables.' }],
    dataSources: ['salesforce', 'xero', 'outlook', 'google_drive'],
    onboardingTips: ['Upload your service descriptions and case studies to Business Knowledge.'],
    aiGuidance: 'Professional services organization. Keep client matters confidential between clients and avoid committing to scope, fees or timelines not on record.',
  },
  {
    id: 'logistics',
    name: 'Logistics & Supply Chain',
    description: 'Carriers, forwarders and distributors tracking shipments and customers.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Shipment', 'Shipments', 'Enquiry', 'Enquiries', 'Service', 'Services', 'Employee', 'Employees'),
    kpis: [
      { id: 'on_time_delivery', label: 'On-time delivery', description: 'Shipments delivered on schedule.' },
      { id: 'open_exceptions', label: 'Open exceptions', description: 'Shipments with delays or issues.' },
      { id: 'quote_turnaround', label: 'Quote turnaround', description: 'Time to answer a rate request.' },
      { id: 'revenue_per_customer', label: 'Revenue per customer', description: 'Revenue concentration by account.' },
    ],
    agents: [
      agent('shipment_tracking', 'Shipment Tracking Agent', 'operations', 'Watches shipments and exceptions.', 'Your focus is shipment tracking: delayed shipments, exceptions and what to tell each customer.'),
      agent('rate_requests', 'Rate Request Assistant', 'sales', 'Handles quote and rate requests.', 'Your focus is rate requests: requests waiting for a quote and quotes waiting for an answer.'),
      agent('account_management', 'Account Manager', 'support', 'Looks after key shipping accounts.', 'Your focus is key accounts: volume trends, open issues and renewal timing.'),
    ],
    workflows: [
      { id: 'exception_alerts', name: 'Exception alerts', description: 'Summarize shipments with new delays.', requiresHumanReview: false },
      { id: 'customer_updates', name: 'Customer delay updates', description: 'Draft delay notices to customers.', requiresHumanReview: true },
    ],
    reportingTemplates: [{ id: 'delivery_performance', name: 'Delivery performance', description: 'On-time rate and exceptions.' }],
    dataSources: ['zapier', 'outlook', 'xero'],
    onboardingTips: ['Connect your shipment data through Zapier or a data source.'],
    aiGuidance: 'Logistics organization. Report shipment status and ETAs exactly as recorded and never promise delivery times the data doesn’t support.',
  },
  {
    id: 'saas_technology',
    name: 'SaaS & Technology',
    description: 'Software and technology companies managing pipeline, customers and renewals.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Opportunity', 'Opportunities', 'Lead', 'Leads', 'Plan', 'Plans', 'Employee', 'Employees'),
    kpis: [
      { id: 'mrr', label: 'Monthly recurring revenue', description: 'Recurring revenue this month.' },
      { id: 'pipeline_coverage', label: 'Pipeline coverage', description: 'Open pipeline against target.' },
      { id: 'churn_risk', label: 'Accounts at risk', description: 'Customers showing churn signals.' },
      { id: 'renewals_due', label: 'Renewals due', description: 'Renewals in the next 90 days.' },
    ],
    agents: [
      agent('sales_development', 'Sales Development Agent', 'sales', 'Qualifies inbound leads and books meetings.', 'Your focus is inbound leads: qualify them, suggest outreach and track meetings booked.'),
      agent('customer_success', 'Customer Success Agent', 'support', 'Finds churn risk and expansion opportunities.', 'Your focus is customer success: accounts at risk, renewals coming up and expansion opportunities.'),
      agent('revenue_operations', 'Revenue Operations Analyst', 'finance', 'Reports on pipeline and revenue.', 'Your focus is revenue operations: pipeline health, forecast and recurring revenue.'),
    ],
    workflows: [
      { id: 'lead_routing', name: 'Lead qualification', description: 'Qualify and route inbound leads.', requiresHumanReview: false },
      { id: 'renewal_alerts', name: 'Renewal alerts', description: 'Flag renewals due in 90 days with context.', requiresHumanReview: false },
      { id: 'churn_outreach', name: 'At-risk outreach', description: 'Draft outreach to at-risk accounts.', requiresHumanReview: true },
    ],
    reportingTemplates: [
      { id: 'revenue_dashboard', name: 'Revenue report', description: 'Pipeline, bookings and recurring revenue.' },
      { id: 'customer_health', name: 'Customer health', description: 'Accounts by health and renewal date.' },
    ],
    dataSources: ['salesforce', 'zoho_crm', 'gmail', 'outlook', 'zapier'],
    onboardingTips: ['Connect your CRM so pipeline and renewal data is live.'],
    aiGuidance: 'Technology organization. Be precise about plans, pricing and product capabilities; never promise features or roadmap dates that aren’t documented.',
  },
  {
    id: 'general_business',
    name: 'General Business',
    description: 'A neutral starting point for any business.',
    regulated: false,
    humanReviewRequired: false,
    terminology: terms('Customer', 'Customers', 'Deal', 'Deals'),
    kpis: [
      { id: 'revenue', label: 'Revenue', description: 'Revenue this period.' },
      { id: 'pipeline_value', label: 'Pipeline value', description: 'Value of open deals.' },
      { id: 'response_time', label: 'Response time', description: 'Time to first reply to customers.' },
      { id: 'open_tasks', label: 'Open tasks', description: 'Tasks due or overdue.' },
    ],
    agents: [
      agent('sales_assistant', 'Sales Assistant', 'sales', 'Keeps deals and follow-ups moving.', 'Your focus is the sales pipeline: stalled deals, quotes awaiting answer and follow-ups that are due.'),
      agent('customer_support', 'Customer Support Agent', 'support', 'Drafts replies to customer questions.', 'Your focus is customer questions: draft accurate replies and route anything unusual to a person.'),
      agent('operations', 'Operations Analyst', 'operations', 'Reports on daily operations.', 'Your focus is daily operations: priorities for today, overdue work and weekly performance.'),
    ],
    workflows: [
      { id: 'followups', name: 'Follow-up reminders', description: 'List follow-ups that are due.', requiresHumanReview: false },
      { id: 'weekly_summary', name: 'Weekly summary', description: 'Summarize the week’s sales and activity.', requiresHumanReview: false },
    ],
    reportingTemplates: [{ id: 'weekly_business', name: 'Weekly business summary', description: 'Sales, pipeline and activity.' }],
    dataSources: ['outlook', 'gmail', 'salesforce', 'xero'],
    onboardingTips: ['Fill in your business profile in Business Knowledge.'],
    aiGuidance: 'Work from the organization’s own records and keep recommendations practical.',
  },
];

const BY_ID = new Map(INDUSTRY_TEMPLATES.map((t) => [t.id, t]));

export function industryTemplate(id: string): IndustryTemplate | undefined {
  return BY_ID.get(id);
}
