// The Privacy Policy and Terms and Conditions, as data. The pages only lay
// this out, so legal text can change here without touching any component.
//
// IMPORTANT: initial drafts written from what the product actually does. They
// must be reviewed by qualified legal counsel before publication. Details the
// codebase cannot verify (legal entity, address, jurisdiction, contact
// addresses) are written as {{PLACEHOLDERS}} and filled in from LEGAL_DETAILS
// below; while a value is null the page shows a highlighted placeholder.

export const LEGAL_DETAILS: Record<string, string | null> = {
  COMPANY_LEGAL_NAME: null,
  REGISTERED_ADDRESS: null,
  COMPANY_REGISTRATION_NUMBER: null,
  PRIVACY_EMAIL: null,
  LEGAL_EMAIL: null,
  GOVERNING_LAW: null,
  EFFECTIVE_DATE: null,
};

/** How each placeholder reads while it is not filled in. */
export const PLACEHOLDER_LABELS: Record<string, string> = {
  COMPANY_LEGAL_NAME: 'Company legal name',
  REGISTERED_ADDRESS: 'Registered address',
  COMPANY_REGISTRATION_NUMBER: 'Company registration number',
  PRIVACY_EMAIL: 'Privacy contact email',
  LEGAL_EMAIL: 'Legal contact email',
  GOVERNING_LAW: 'Governing law and jurisdiction',
  EFFECTIVE_DATE: 'Effective date',
};

export type LegalBlock = string | { list: string[] };

export interface LegalSection {
  id: string;
  heading: string;
  blocks: LegalBlock[];
}

export interface LegalDocument {
  title: string;
  description: string;
  intro: string[];
  sections: LegalSection[];
}

export const PRIVACY_POLICY: LegalDocument = {
  title: 'Privacy Policy',
  description: 'How Haive AI collects, uses, stores and protects personal and business information.',
  intro: [
    'This Privacy Policy explains how {{COMPANY_LEGAL_NAME}} (“Haive”, “we”, “us”) collects, uses, shares and protects information when you visit our website or use the Haive AI platform (the “Service”).',
    'Effective date: {{EFFECTIVE_DATE}}.',
  ],
  sections: [
    {
      id: 'who-we-are',
      heading: 'Who we are',
      blocks: [
        'The Service is provided by {{COMPANY_LEGAL_NAME}}, registered at {{REGISTERED_ADDRESS}} (registration number {{COMPANY_REGISTRATION_NUMBER}}).',
        'When a business uses Haive, that business decides what data it connects and how its team uses the Service. For that business data we act on the business’s instructions; for website visitors and account administration we decide how information is used.',
      ],
    },
    {
      id: 'information-we-collect',
      heading: 'Information we collect',
      blocks: [
        'Account information: your name, business email address, password (stored only as a one-way hash), organization name, role, and two-factor authentication settings.',
        'Business data you connect or provide, which may include:',
        {
          list: [
            'CRM records such as contacts, accounts, deals, quotes and notes;',
            'emails and calendar entries from mailboxes you connect (for example Outlook, Gmail or Zoho Mail);',
            'call recordings, transcripts, summaries and scores from Call Copilot;',
            'documents and files you upload or connect from Google Drive or OneDrive;',
            'accounting and payroll data from connected services such as Xero, Zoho Books, Zoho Payroll, MYOB or Square;',
            'conversations with the Haive AI agent, including voice input you choose to use.',
          ],
        },
        'Usage and technical information: sign-in times, active sessions, IP address and approximate location derived from it, browser type, and records of actions taken in the Service (audit logs).',
        'Contact form information: if you contact us through the website, the details you submit (name, business email, company, phone number, website, industry, company size and your message).',
        'Billing information: subscription and credit purchase records. Card and payment details are handled by our payment processors; we do not store full card numbers.',
      ],
    },
    {
      id: 'how-we-use-information',
      heading: 'How we use information',
      blocks: [
        {
          list: [
            'to provide, operate and secure the Service, including signing you in and keeping sessions safe;',
            'to perform the features you use: answering questions, raising findings, preparing actions for approval, drafting replies, coaching calls and generating reports;',
            'to respond to enquiries and demo requests;',
            'to process payments and manage subscriptions;',
            'to send service emails such as verification codes, invitations, security alerts and notifications you have turned on;',
            'to monitor reliability, prevent abuse and investigate security incidents;',
            'to comply with legal obligations.',
          ],
        },
        'We do not sell personal information. We do not use your business data to advertise to you.',
      ],
    },
    {
      id: 'ai-processing',
      heading: 'AI processing',
      blocks: [
        'Haive uses large language models provided by third parties (currently including OpenAI, Google and Anthropic) to understand requests, generate answers, draft content and analyse calls. When a feature needs it, the relevant part of your data is sent to the model provider to produce a result.',
        'We use these providers through their business APIs. {{COMPANY_LEGAL_NAME}} will describe each provider’s data-retention and training terms in its sub-processor list. AI-generated output can be inaccurate; features that change your business data require a person’s approval (see our Terms and Conditions).',
        'Many of Haive’s background findings are calculated directly from your records without an AI model.',
      ],
    },
    {
      id: 'third-party-integrations',
      heading: 'Third-party integrations',
      blocks: [
        'When you connect a third-party service, you authorise Haive to access it with the permissions you grant. Haive accesses only what the features you use need, and you can disconnect an integration at any time from Settings.',
        'Your use of third-party services is also governed by their own terms and privacy policies.',
      ],
    },
    {
      id: 'sharing',
      heading: 'How we share information',
      blocks: [
        'We share information only with service providers that help us run the Service (sub-processors), such as cloud hosting, email delivery, telephony, AI model providers, AI observability and payment processing; with your organization’s administrators as part of the Service; when required by law; or in connection with a merger or acquisition, subject to this Policy.',
        'A current list of sub-processors is available on request from {{PRIVACY_EMAIL}}.',
      ],
    },
    {
      id: 'storage-and-security',
      heading: 'Data storage and security',
      blocks: [
        'Data is stored on cloud infrastructure operated by our hosting provider. Each business’s data is kept separate in every query the Service makes.',
        'Our safeguards include encryption of integration credentials at rest, encrypted connections in transit, hashed passwords, optional two-factor authentication, role- and module-based access controls, rate limiting, removal of credentials from logs, and audit logging of actions.',
        'No system is perfectly secure. If we become aware of a breach affecting your information, we will notify you as required by law.',
      ],
    },
    {
      id: 'cookies',
      heading: 'Cookies and analytics',
      blocks: [
        'The Service uses your browser’s local storage to keep you signed in and to remember display preferences such as your organization’s branding. These are strictly necessary for the Service to work.',
        'The website does not currently use third-party advertising or analytics cookies. If that changes, we will update this Policy and, where required, ask for your consent first.',
      ],
    },
    {
      id: 'retention',
      heading: 'Data retention',
      blocks: [
        'We keep account and business data for as long as your organization’s account is active, and then delete or anonymise it within a reasonable period unless we must keep it for legal reasons. Some operational records are kept for shorter periods; for example, closed findings expire after 60 days.',
        'Contact form enquiries are kept for as long as needed to respond and follow up, and then deleted.',
      ],
    },
    {
      id: 'your-rights',
      heading: 'Your rights',
      blocks: [
        'Depending on where you live, you may have the right to access, correct, delete or export your personal information, to object to or restrict certain processing, and to withdraw consent.',
        'If your information is held on behalf of a business that uses Haive, please contact that business first; we will help them respond. Otherwise, contact us at {{PRIVACY_EMAIL}}. You may also have the right to complain to your local data protection authority.',
      ],
    },
    {
      id: 'children',
      heading: 'Children',
      blocks: ['The Service is intended for businesses and is not directed at children. We do not knowingly collect information from children.'],
    },
    {
      id: 'changes',
      heading: 'Changes to this Policy',
      blocks: ['We may update this Policy from time to time. We will post the new version here with a new effective date and, for material changes, notify account owners in advance.'],
    },
    {
      id: 'contact',
      heading: 'Contact us',
      blocks: ['Questions about this Policy or your information can be sent to {{PRIVACY_EMAIL}} or by post to {{COMPANY_LEGAL_NAME}}, {{REGISTERED_ADDRESS}}.'],
    },
  ],
};

export const TERMS: LegalDocument = {
  title: 'Terms and Conditions',
  description: 'The terms that govern access to and use of the Haive AI platform.',
  intro: [
    'These Terms and Conditions (“Terms”) govern your access to and use of the Haive AI website and platform (the “Service”) provided by {{COMPANY_LEGAL_NAME}} (“Haive”, “we”, “us”).',
    'Effective date: {{EFFECTIVE_DATE}}.',
  ],
  sections: [
    {
      id: 'acceptance',
      heading: 'Acceptance of terms',
      blocks: [
        'By creating an account or using the Service you agree to these Terms. If you use the Service on behalf of an organization, you confirm that you are authorised to accept these Terms for it, and “you” includes that organization.',
      ],
    },
    {
      id: 'accounts',
      heading: 'Account registration',
      blocks: [
        'You must provide accurate information when registering and keep it up to date. You are responsible for your credentials and for all activity under your account. We recommend enabling two-factor authentication.',
        'Account owners and administrators control who in their organization has access and which modules and permissions each person holds.',
      ],
    },
    {
      id: 'responsibilities',
      heading: 'Your responsibilities',
      blocks: [
        {
          list: [
            'You are responsible for the data you connect to the Service and for having the right to process it, including any notices or consents required to record and analyse calls or to process customers’ emails.',
            'You are responsible for reviewing AI-generated content before relying on it or sending it to others.',
            'You are responsible for approving or declining actions Haive prepares, and for the approvals given by people in your organization.',
          ],
        },
      ],
    },
    {
      id: 'acceptable-use',
      heading: 'Acceptable use',
      blocks: [
        'You agree not to:',
        {
          list: [
            'use the Service for anything unlawful, deceptive, harassing or harmful;',
            'send unsolicited bulk messages or spam through connected channels;',
            'attempt to gain unauthorised access to the Service, other accounts or connected systems;',
            'interfere with or overload the Service, or bypass rate limits, usage limits or security controls;',
            'reverse engineer the Service except where the law allows it;',
            'use the Service to build a competing product.',
          ],
        },
      ],
    },
    {
      id: 'ai-outputs',
      heading: 'AI-generated outputs',
      blocks: [
        'The Service uses artificial intelligence to produce answers, drafts, summaries, scores, findings and recommendations. AI output can be incomplete or wrong and is provided for your consideration, not as professional, legal, financial or other advice.',
        'Actions that change your business data run only after approval by an authorised person, and certain actions (such as payments or deleting records) are never performed by Haive. You remain responsible for decisions made using the Service.',
        'As between you and us, you own the business data you provide and, to the extent permitted by law, the outputs generated for you.',
      ],
    },
    {
      id: 'third-party',
      heading: 'Third-party integrations',
      blocks: [
        'The Service connects to third-party products you choose to use. We are not responsible for third-party services, their availability, or changes they make that affect an integration. Your use of them is governed by their terms.',
      ],
    },
    {
      id: 'ip',
      heading: 'Intellectual property',
      blocks: [
        'We and our licensors own the Service, including its software, design and branding. We grant you a limited, non-exclusive, non-transferable right to use the Service during your subscription in line with these Terms.',
        'You grant us the rights needed to host, process and display your data solely to provide and improve the Service and keep it secure. If you send us feedback, we may use it without obligation to you.',
      ],
    },
    {
      id: 'payment',
      heading: 'Subscription and payment',
      blocks: [
        'Paid plans, usage credits and add-ons are billed as shown at the time of purchase. Fees are payable in advance through our payment processors and, unless the law requires otherwise, are non-refundable.',
        'AI usage may draw on prepaid credits. If a subscription lapses or credits run out, access to some features may be paused until payment is made. We may change prices with reasonable advance notice, effective from your next billing period.',
      ],
    },
    {
      id: 'availability',
      heading: 'Service availability',
      blocks: [
        'We work to keep the Service available and secure, but we do not guarantee uninterrupted or error-free operation. We may carry out maintenance, and may change or discontinue features, giving reasonable notice of material changes where we can.',
      ],
    },
    {
      id: 'liability',
      heading: 'Limitation of liability',
      blocks: [
        'To the maximum extent permitted by law, the Service is provided “as is”, and we are not liable for indirect, incidental, special, consequential or punitive damages, or for loss of profits, revenue, data or goodwill.',
        'Our total liability arising out of or relating to the Service is limited to the amounts you paid us for the Service in the twelve months before the event giving rise to the claim. Nothing in these Terms limits liability that cannot be limited by law.',
      ],
    },
    {
      id: 'termination',
      heading: 'Termination',
      blocks: [
        'You may stop using the Service and close your account at any time. We may suspend or terminate access if you materially breach these Terms, fail to pay, or if required by law.',
        'On termination your right to use the Service ends. We will make your data available for export for a reasonable period on request, after which it will be deleted in line with our Privacy Policy.',
      ],
    },
    {
      id: 'law',
      heading: 'Governing law',
      blocks: ['These Terms are governed by the laws of {{GOVERNING_LAW}}, and the courts of that jurisdiction have exclusive jurisdiction over any dispute.'],
    },
    {
      id: 'changes',
      heading: 'Changes to these Terms',
      blocks: [
        'We may update these Terms from time to time. We will post the updated Terms here with a new effective date and notify account owners of material changes in advance. Continued use after changes take effect means you accept them.',
      ],
    },
    {
      id: 'contact',
      heading: 'Contact',
      blocks: ['Questions about these Terms can be sent to {{LEGAL_EMAIL}} or by post to {{COMPANY_LEGAL_NAME}}, {{REGISTERED_ADDRESS}}.'],
    },
  ],
};
