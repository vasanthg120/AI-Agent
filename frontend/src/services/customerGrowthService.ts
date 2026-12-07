import { axiosClient } from '@/api/axiosClient';

// Customer Growth (backend/src/customer-growth): purchase history, profit &
// margin, reorder predictions, follow-ups and AI sales recommendations for the
// Customers page. Every figure is worked out by the backend from the
// business's own records; a null means "not recorded", never zero.

export interface PurchaseLine {
  orderId: string;
  orderNumber: string;
  date?: string;
  product: string;
  productKey: string | null;
  quantity: number | null;
  unitPrice: number | null;
  salesValue: number;
  cost: number | null;
  grossProfit: number | null;
  marginPct: number | null;
  costLabel?: string;
  marginLabel?: string;
}

export interface PurchaseOrder {
  id: string;
  number: string;
  date?: string;
  value: number;
  tax: number;
  taxRecorded: boolean;
  netSales: number;
  cost: number | null;
  grossProfit: number | null;
  marginPct: number | null;
  paid: number;
  outstanding: number;
  fromWonDeal: boolean;
  itemised: boolean;
  lines: PurchaseLine[];
}

export interface ProductStat {
  key: string;
  productId?: string;
  name: string;
  orders: number;
  quantity: number;
  netSales: number;
  lastPurchasedAt?: string;
  lastUnitPrice: number | null;
  priceHistory: { date?: string; unitPrice: number; orderNumber: string }[];
  attributable: { orders: number; netSales: number; cost: number; grossProfit: number; marginPct: number | null } | null;
}

export interface PurchaseSummary {
  currency: string;
  totalOrders: number;
  totalSales: number;
  totalTax: number;
  totalNetSales: number;
  totalCost: number | null;
  grossProfit: number | null;
  averageMarginPct: number | null;
  ordersWithCost: number;
  ordersWithoutCost: number;
  ordersWithoutTax: number;
  firstPurchaseAt?: string;
  lastPurchaseAt?: string;
  averageDaysBetweenPurchases: number | null;
  payment: { status: string; label: string; billed: number; paid: number | null; outstanding: number | null; overdueAmount: number };
  notes: string[];
}

export interface MarginOrderRef {
  id: string;
  number: string;
  date?: string;
  marginPct: number;
  grossProfit: number;
}

export interface MarginIntelligence {
  revenue: number;
  costOfGoodsSold: number | null;
  grossProfit: number | null;
  averageMarginPct: number | null;
  coverage: { ordersWithCost: number; orders: number; netSalesWithCost: number };
  highestMarginOrder: MarginOrderRef | null;
  lowestMarginOrder: MarginOrderRef | null;
  mostProfitableProducts: { key: string; name: string; grossProfit: number; marginPct: number | null; orders: number }[];
  leastProfitableProducts: { key: string; name: string; grossProfit: number; marginPct: number | null; orders: number }[];
  sellingPriceTrends: { key: string; name: string; points: { date?: string; unitPrice: number }[]; changePct: number | null }[];
  marginTrend: { date?: string; orderNumber: string; marginPct: number }[];
  notes: string[];
}

export type ReorderStatus = 'overdue' | 'due_today' | 'upcoming' | 'scheduled' | 'no_purchases';

export interface ReorderPrediction {
  status: ReorderStatus;
  method: 'predicted' | 'estimated' | 'manual' | null;
  expectedOn: string | null;
  calculatedOn: string | null;
  intervalDays: number | null;
  confidence: 'high' | 'medium' | 'low' | null;
  daysUntil: number | null;
  lastPurchaseOn: string | null;
  daysSinceLastPurchase: number | null;
  purchaseDays: number;
  flags: { notPurchasedRecently: boolean; decliningFrequency: boolean; repeatOpportunity: boolean };
  seasonalMonths: number[];
  products: { key: string; name: string; purchases: number; medianIntervalDays: number; lastPurchasedOn: string; expectedOn: string; typicalQuantity: number | null }[];
  estimatedOrderValue: number | null;
  reasons: string[];
}

export interface Recommendation {
  key: string;
  productId?: string;
  name: string;
  kind: 'repeat' | 'cross_sell';
  suggestedQuantity: number | null;
  quantityBasis: string;
  suggestedUnitPrice: number | null;
  priceBasis: string;
  catalogUnitPrice: number | null;
  estimatedSales: number | null;
  estimatedCost: number | null;
  costBasis: string;
  expectedGrossProfit: number | null;
  expectedMarginPct: number | null;
  availability: 'active' | 'inactive' | 'not_in_catalog';
  belowMinimumMarkup: boolean | null;
  openQuotation?: string;
  reasons: string[];
  missing: string[];
}

export interface RecommendationSet {
  currency: string;
  eligible: boolean;
  items: Recommendation[];
  totals: { estimatedSales: number | null; estimatedCost: number | null; expectedGrossProfit: number | null; expectedMarginPct: number | null; pricedItems: number; costedItems: number };
  targetMargin: { pct: number; basis: string } | null;
  policy: { minimumMarkupPct: number | null; salesDiscountPct: number | null };
  notes: string[];
}

export interface RecommendationInsight {
  summary: string;
  items: { key: string; rank: number; reason: string; talkingPoint: string }[];
  cautions: string[];
  generatedAt: string;
  stale: boolean;
}

export type OpportunityStatus = 'not_contacted' | 'contacted' | 'quotation_sent' | 'converted' | 'lost' | 'closed';
export type FollowUpView = 'all' | 'upcoming' | 'due_today' | 'overdue' | 'not_contacted' | 'contacted' | 'quotation_sent' | 'converted' | 'lost';

export interface FollowUp {
  id: string;
  customerId: string;
  cycleKey: string;
  status: OpportunityStatus;
  customerName: string;
  company?: string;
  currency: string;
  lastPurchaseOn?: string;
  lastOrderValue?: number;
  lastOrderMarginPct?: number | null;
  expectedReorderOn: string;
  method: 'predicted' | 'estimated' | 'manual';
  confidence?: string | null;
  assignedUserId?: string | null;
  assignedName?: string | null;
  recommendedProducts: { key: string; name: string; quantity: number | null }[];
  estimatedValue: number | null;
  estimatedGrossProfit: number | null;
  nextFollowUpOn?: string;
  notes: { id: string; text: string; byName: string; at: string }[];
  lostReason?: string | null;
  quotationId?: string;
  quotationNumber?: string;
  convertedOrderId?: string;
  contactedAt?: string;
  history: { status: OpportunityStatus; at: string; by: string; note?: string }[];
  createdAt: string;
  updatedAt: string;
  dueOn: string;
  dueState: 'overdue' | 'due_today' | 'upcoming' | 'closed';
}

export interface CustomerIntelligence {
  customer: { id: string; name: string; company?: string; repName?: string; currency: string; archived: boolean };
  today: string;
  timeZone: string;
  summary: PurchaseSummary;
  orders: { page: number; pageSize: number; total: number; items: PurchaseOrder[] };
  products: ProductStat[];
  margin: MarginIntelligence;
  reorder: ReorderPrediction;
  recommendations: RecommendationSet;
  aiInsight: RecommendationInsight | null;
  opportunity: FollowUp | null;
  canEdit: boolean;
  canAdjustReorder: boolean;
}

export interface GrowthDashboard {
  today: string;
  timeZone: string;
  currency: string;
  totalCustomers: number;
  upcomingReorders: number;
  followUpsDueToday: number;
  overdueFollowUps: number;
  openOpportunities: number;
  potentialPipeline: number;
  potentialGrossProfit: number | null;
  grossProfitCoverage: { withMargin: number; open: number };
  note: string;
}

export interface FollowUpList {
  view: FollowUpView;
  page: number;
  pageSize: number;
  total: number;
  today: string;
  items: FollowUp[];
}

export type FollowUpAction =
  | 'mark_contacted'
  | 'add_note'
  | 'schedule'
  | 'assign'
  | 'quotation_created'
  | 'close'
  | 'mark_lost'
  | 'reopen'
  | 'set_expected';

export interface AssistantAnswer {
  answer: string;
  citations: string[];
  unavailable: string[];
  grounded: boolean;
  evidence: { id: string; kind: string; label: string }[];
}

export const customerGrowthService = {
  async dashboard(): Promise<GrowthDashboard> {
    const { data } = await axiosClient.get<GrowthDashboard>('/customer-growth/dashboard');
    return data;
  },
  async listFollowUps(params: { view?: FollowUpView; page?: number; pageSize?: number; search?: string; mine?: boolean }): Promise<FollowUpList> {
    const { data } = await axiosClient.get<FollowUpList>('/customer-growth/follow-ups', {
      params: { ...params, mine: params.mine ? 'true' : undefined, search: params.search || undefined },
    });
    return data;
  },
  async updateFollowUp(
    id: string,
    body: { action: FollowUpAction; note?: string; nextFollowUpOn?: string; assigneeId?: string; lostReason?: string; quotationId?: string; expectedOn?: string },
  ): Promise<FollowUp> {
    const { data } = await axiosClient.patch<FollowUp>(`/customer-growth/follow-ups/${encodeURIComponent(id)}`, body);
    return data;
  },
  async sync(): Promise<{ created: number; converted: number }> {
    const { data } = await axiosClient.post<{ created: number; converted: number }>('/customer-growth/sync');
    return data;
  },
  async customer(id: string, page = 1, pageSize = 20): Promise<CustomerIntelligence> {
    const { data } = await axiosClient.get<CustomerIntelligence>(`/customer-growth/customers/${encodeURIComponent(id)}`, { params: { page, pageSize } });
    return data;
  },
  async setExpectedReorder(id: string, expectedOn: string | null): Promise<ReorderPrediction> {
    const { data } = await axiosClient.put<ReorderPrediction>(`/customer-growth/customers/${encodeURIComponent(id)}/expected-reorder`, { expectedOn });
    return data;
  },
  async insight(id: string, refresh = false): Promise<RecommendationInsight> {
    const { data } = await axiosClient.post<RecommendationInsight>(`/customer-growth/customers/${encodeURIComponent(id)}/recommendations/insight`, undefined, {
      params: refresh ? { refresh: 'true' } : undefined,
    });
    return data;
  },
  async ask(id: string, question: string): Promise<AssistantAnswer> {
    const { data } = await axiosClient.post<AssistantAnswer>(`/customer-growth/customers/${encodeURIComponent(id)}/ask`, { question });
    return data;
  },
};

export const FOLLOW_UP_STATUS_LABEL: Record<OpportunityStatus, string> = {
  not_contacted: 'Not contacted',
  contacted: 'Contacted',
  quotation_sent: 'Quotation sent',
  converted: 'Converted to order',
  lost: 'Lost',
  closed: 'Closed',
};

export const FOLLOW_UP_STATUS_VARIANT: Record<OpportunityStatus, 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info'> = {
  not_contacted: 'warning',
  contacted: 'info',
  quotation_sent: 'accent',
  converted: 'success',
  lost: 'danger',
  closed: 'neutral',
};

export const REORDER_STATUS_LABEL: Record<ReorderStatus, string> = {
  overdue: 'Overdue',
  due_today: 'Due today',
  upcoming: 'Upcoming',
  scheduled: 'Scheduled',
  no_purchases: 'No purchases yet',
};
