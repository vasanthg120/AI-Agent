from pydantic import BaseModel, Field


class ChatRequest(BaseModel):
    user_id: str
    conversation_id: str
    message: str
    agent_id: str | None = None
    # Documents sent with this message (ids in chat_attachments) - the rest of
    # the conversation's documents are found by conversation_id.
    attachment_ids: list[str] = []
    # What the person has open in HaiVE right now (a call, a finding, a deal), described by
    # NestJS from records they may see, so "this call" or "the customer" needs no explaining.
    page_context: str | None = Field(default=None, max_length=4000)
    # The reply will be spoken aloud (voice chat), so it is written as speech.
    voice: bool = False


class ChatResponse(BaseModel):
    reply: str
    tools_used: list[str] = []
    # Contextual follow-up prompts (see app.agent.orchestrator._attach_suggestions)
    # — default-valued so this is backward compatible with any existing caller
    # that doesn't read it. Always [] for the Groq "general" fast lane.
    suggestions: list[str] = []
    # This turn's server-generated id (the delegated execution record's
    # requestId), so the caller can link its saved reply to that record.
    # Optional: older callers ignore it.
    request_id: str | None = None


class IngestResponse(BaseModel):
    document_id: str
    chunks: int
    status: str


class RoleKpi(BaseModel):
    name: str
    description: str


class RoleGenerateResponse(BaseModel):
    documentId: str
    chunks: int
    sourceDocumentName: str
    name: str
    department: str
    description: str
    goals: list[str]
    responsibilities: list[str]
    dailyTasks: list[str]
    weeklyTasks: list[str]
    kpis: list[RoleKpi]
    systemPrompt: str


class RoleGenerateFromDescriptionRequest(BaseModel):
    description: str
    user_id: str


# Agent Builder Phase 1's Describe method — same fields as
# RoleGenerateResponse minus the document-specific ones (documentId/chunks/
# sourceDocumentName), since there's no uploaded file to embed.
class RoleGenerateFromDescriptionResponse(BaseModel):
    name: str
    department: str
    description: str
    goals: list[str]
    responsibilities: list[str]
    dailyTasks: list[str]
    weeklyTasks: list[str]
    kpis: list[RoleKpi]
    systemPrompt: str


class SourceRef(BaseModel):
    documentId: str


class FinanceTaxDetails(BaseModel):
    gstAmount: float | None = None
    vatAmount: float | None = None
    taxRatePct: float | None = None
    taxType: str | None = None


class FinanceBankDetails(BaseModel):
    bankName: str | None = None
    accountNumber: str | None = None
    ifscOrSwift: str | None = None
    accountHolderName: str | None = None


class BusinessProfileSyncResponse(BaseModel):
    documentId: str
    chunkCount: int


class EmailAnalysisResponse(BaseModel):
    intent: str
    priority: str
    urgency: str
    sentiment: str
    recommendedAction: str
    shouldDraft: bool
    draftReply: str | None = None
    draftReasoning: str | None = None
    requestedItems: str | None = None
    draftWrittenFromOurPerspective: bool | None = None
    # Someone here still has to answer or act, whether or not a draft was written.
    humanActionRequired: bool | None = None


class BusinessDocumentExtractResponse(BaseModel):
    vectorDocumentId: str
    vectorChunkCount: int
    title: str
    assetType: str
    summary: str
    keyTopics: list[str] = []
    extractedEntities: dict = {}
    missingFields: list[str] = []
    inconsistencyNotes: list[str] = []


class BusinessKnowledgeChatSource(BaseModel):
    index: int
    sourceType: str
    documentId: str | None = None
    filename: str | None = None
    snippet: str


class BusinessKnowledgeChatResponse(BaseModel):
    answer: str
    sources: list[BusinessKnowledgeChatSource] = []


class FinanceExtractResponse(BaseModel):
    vectorDocumentId: str
    vectorChunkCount: int
    vendorName: str | None = None
    vendorId: str | None = None
    invoiceNumber: str | None = None
    poNumber: str | None = None
    invoiceDate: str | None = None
    dueDate: str | None = None
    paymentDate: str | None = None
    paymentAmount: float | None = None
    currency: str | None = None
    amountPaid: float | None = None
    documentKind: str | None = None
    taxAmount: float | None = None
    taxDetails: FinanceTaxDetails | None = None
    deliveryCharges: float | None = None
    isSubscriptionPayment: bool = False
    subscriptionProvider: str | None = None
    subscriptionCharges: float | None = None
    paymentMethod: str | None = None
    bankDetails: FinanceBankDetails | None = None
    department: str | None = None
    costCenter: str | None = None
    paymentStatus: str
    expenseCategory: str
    otherFinancialInfo: dict = {}
    summary: str
    missingFields: list[str] = []
    inconsistencyNotes: list[str] = []
