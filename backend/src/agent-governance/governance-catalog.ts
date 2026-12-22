// What python-agent can be restricted on. governance-catalog.contract.json holds
// the same data and both test suites check their own copy against it, so a tool,
// capability or specialist added in python-agent fails a test until it is added here.

export const GOVERNANCE_CATALOG = {
  "tools": {
    "business_insights": {
      "integration": "internal",
      "dataCategory": "business_data",
      "approvalCategory": "integration"
    },
    "calendar_tool": {
      "integration": "outlook",
      "dataCategory": "calendar",
      "approvalCategory": "integration"
    },
    "call_reviews": {
      "integration": "internal",
      "dataCategory": "employees",
      "approvalCategory": "integration"
    },
    "crm_account": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_contact": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_create_task": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_deal": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_note": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_pipeline_summary": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_product": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_quote": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_source_records": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "crm_tag": {
      "integration": "crm",
      "dataCategory": "crm",
      "approvalCategory": "crm_write"
    },
    "employee_lookup": {
      "integration": "internal",
      "dataCategory": "employees",
      "approvalCategory": "integration"
    },
    "gmail_lookup": {
      "integration": "gmail",
      "dataCategory": "email",
      "approvalCategory": "integration"
    },
    "gorilladash_action": {
      "integration": "gorilladash",
      "dataCategory": "crm",
      "approvalCategory": "integration"
    },
    "gorilladash_lookup": {
      "integration": "gorilladash",
      "dataCategory": "crm",
      "approvalCategory": "integration"
    },
    "integration_capabilities": {
      "integration": "custom_integrations",
      "dataCategory": "internal",
      "approvalCategory": "integration"
    },
    "integration_execute": {
      "integration": "custom_integrations",
      "dataCategory": "external",
      "approvalCategory": "integration"
    },
    "outlook_lookup": {
      "integration": "outlook",
      "dataCategory": "email",
      "approvalCategory": "integration"
    },
    "query_database": {
      "integration": "internal",
      "dataCategory": "business_data",
      "approvalCategory": "integration"
    },
    "remember": {
      "integration": "internal",
      "dataCategory": "internal",
      "approvalCategory": "integration"
    },
    "search_business_context": {
      "integration": "internal",
      "dataCategory": "business_data",
      "approvalCategory": "integration"
    },
    "search_documents": {
      "integration": "internal",
      "dataCategory": "documents",
      "approvalCategory": "integration"
    },
    "send_email": {
      "integration": "email_smtp",
      "dataCategory": "email",
      "approvalCategory": "communication"
    },
    "send_whatsapp_message": {
      "integration": "whatsapp",
      "dataCategory": "external",
      "approvalCategory": "communication"
    },
    "web_search": {
      "integration": "web_search",
      "dataCategory": "external",
      "approvalCategory": "integration"
    },
    "zapier": {
      "integration": "zapier",
      "dataCategory": "external",
      "approvalCategory": "integration"
    },
    "zoho_mail_lookup": {
      "integration": "zoho_mail",
      "dataCategory": "email",
      "approvalCategory": "integration"
    }
  },
  "integrations": [
    "crm",
    "outlook",
    "gmail",
    "zoho_mail",
    "email_smtp",
    "whatsapp",
    "gorilladash",
    "zapier",
    "custom_integrations",
    "web_search",
    "internal"
  ],
  "dataCategories": [
    "crm",
    "email",
    "calendar",
    "documents",
    "business_data",
    "employees",
    "external",
    "internal"
  ],
  "approvalCategories": [
    "communication",
    "crm_write",
    "financial",
    "integration"
  ],
  "capabilities": [
    {
      "id": "crm_records",
      "name": "CRM records"
    },
    {
      "id": "sales_pipeline",
      "name": "Sales pipeline"
    },
    {
      "id": "connected_data_sources",
      "name": "Connected CRM data sources"
    },
    {
      "id": "gorilladash_data",
      "name": "Gorilla Dash data"
    },
    {
      "id": "crm_task_preview",
      "name": "CRM follow-up preview"
    },
    {
      "id": "quoted_value_analysis",
      "name": "Quoted and deal value analysis"
    },
    {
      "id": "invoice_payment_status",
      "name": "Invoices and payments"
    },
    {
      "id": "email_reading",
      "name": "Email reading"
    },
    {
      "id": "calendar_reading",
      "name": "Calendar reading"
    },
    {
      "id": "connected_app_actions",
      "name": "Connected app actions (preview)"
    },
    {
      "id": "integration_discovery",
      "name": "Connected integrations overview"
    },
    {
      "id": "business_knowledge_search",
      "name": "Business knowledge search"
    },
    {
      "id": "document_search",
      "name": "Uploaded document search"
    },
    {
      "id": "public_web_research",
      "name": "Public web research"
    },
    {
      "id": "saved_notes",
      "name": "Saved notes and preferences"
    },
    {
      "id": "employee_directory",
      "name": "Employee directory"
    },
    {
      "id": "metric_analysis",
      "name": "Metric analysis"
    },
    {
      "id": "report_composition",
      "name": "Report composition"
    },
    {
      "id": "message_drafting",
      "name": "Message drafting"
    }
  ],
  "specialists": [
    {
      "id": "sales",
      "name": "Sales Specialist"
    },
    {
      "id": "crm",
      "name": "CRM Specialist"
    },
    {
      "id": "finance",
      "name": "Finance Specialist"
    },
    {
      "id": "marketing",
      "name": "Marketing Specialist"
    },
    {
      "id": "research",
      "name": "Research Specialist"
    },
    {
      "id": "analytics",
      "name": "Analytics Specialist"
    },
    {
      "id": "communication",
      "name": "Communication Specialist"
    },
    {
      "id": "document",
      "name": "Document Specialist"
    },
    {
      "id": "customer_support",
      "name": "Customer Support Specialist"
    },
    {
      "id": "integration",
      "name": "Integration Specialist"
    },
    {
      "id": "hr",
      "name": "HR Specialist"
    }
  ]
};
