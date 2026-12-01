declare const _default: () => {
    port: number;
    nodeEnv: string;
    corsOrigin: string;
    mongoUri: string;
    pythonAgentUrl: string;
    redisUrl: string;
    plivo: {
        publicBaseUrl: string;
        apiBaseUrl: string;
        defaultCountryCode: string;
    };
    twilio: {
        publicBaseUrl: string;
        apiBaseUrl: string;
        defaultCountryCode: string;
    };
    dataSources: {
        webhookBaseUrl: string;
    };
    chat: {
        attachments: {
            maxFileBytes: number;
            maxPerMessage: number;
            maxPerConversation: number;
            retentionDays: number;
        };
    };
    gorilladash: {
        apiBaseUrl: string;
    };
    jwt: {
        secret: string | undefined;
        expiresIn: string;
    };
    encryptionKey: string;
    mail: {
        host: string;
        port: number;
        user: string;
        password: string;
        from: string;
        appUrl: string;
    };
    webPush: {
        publicKey: string;
        privateKey: string;
        subject: string;
    };
    integrations: {
        crm: {
            baseUrl: string;
            apiKey: string;
        };
        msGraph: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            adminConsentRedirectUri: string;
        };
        google: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
        zoho: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            accountsBaseUrl: string;
        };
        xero: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
        square: {
            redirectUri: string;
        };
        zohobooks: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            accountsBaseUrl: string;
        };
        zohopayroll: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            accountsBaseUrl: string;
        };
        myob: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
        salesforce: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            authBaseUrl: string;
        };
    };
    cloudFiles: {
        google: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
        microsoft: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
    };
    oauth: {
        google: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
        microsoft: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
            tenant: string;
        };
        github: {
            clientId: string;
            clientSecret: string;
            redirectUri: string;
        };
    };
    billing: {
        creditValueInCurrency: number;
        targetGrossMargin: number;
        freeTrialCredits: number;
        autoRechargeDefault: boolean;
        reservationCeilingCredits: number;
        reservationTimeoutMinutes: number;
        callCopilotMeteringEnabled: boolean;
        lowBalanceThresholdCredits: number;
        currency: string;
        usdToCurrencyRate: number;
        autoPayMaxConsecutiveFailures: number;
        orgScopingEnabled: boolean;
        subscriptionRenewalGraceAttempts: number;
        paymentMode: string;
        activePaymentProvider: string;
        razorpay: {
            live: {
                keyId: string;
                keySecret: string;
                webhookSecret: string;
            };
            test: {
                keyId: string;
                keySecret: string;
                webhookSecret: string;
            };
        };
        stripe: {
            live: {
                secretKey: string;
                publishableKey: string;
                webhookSecret: string;
            };
            test: {
                secretKey: string;
                publishableKey: string;
                webhookSecret: string;
            };
        };
        cashfree: {
            live: {
                clientId: string;
                clientSecret: string;
                webhookSecret: string;
            };
            test: {
                clientId: string;
                clientSecret: string;
                webhookSecret: string;
            };
            env: string;
        };
    };
    emailSla: {
        enabled: boolean;
        escalationEnabled: boolean;
        aiFollowupActionsEnabled: boolean;
    };
};
export default _default;
