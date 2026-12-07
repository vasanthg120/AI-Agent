import { ChatExecutionHistoryService } from './chat-execution-history.service';
import { Request } from 'express';
import { JwtPayload } from '../auth/jwt-payload.interface';
import { ChatService } from './chat.service';
import { RenameConversationDto } from './dto/rename-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { SetConversationFlagDto } from './dto/set-conversation-flag.dto';
import { UsersService } from '../users/users.service';
export declare class ChatController {
    private chatService;
    private usersService;
    private executionHistory;
    constructor(chatService: ChatService, usersService: UsersService, executionHistory: ChatExecutionHistoryService);
    listAgents(user: JwtPayload): Promise<Omit<{
        assignedDepartments: string[];
        assignedUserIds: string[];
        id: string;
        name: string;
        description: string;
        avatarColor: string;
    }, "assignedDepartments" | "assignedUserIds">[]>;
    listConversations(user: JwtPayload): Promise<{}>;
    getConversation(user: JwtPayload, id: string): Promise<{} | null>;
    getExecutionHistory(user: JwtPayload, id: string, limit?: string, before?: string): Promise<import("./chat-execution-history.service").ExecutionHistoryPage>;
    renameConversation(user: JwtPayload, id: string, dto: RenameConversationDto): Promise<{
        status: string;
    }>;
    setConversationFlag(user: JwtPayload, id: string, dto: SetConversationFlagDto): Promise<{
        status: string;
    }>;
    deleteConversation(user: JwtPayload, id: string): Promise<{
        status: string;
    }>;
    sendMessage(user: JwtPayload, req: Request, dto: SendMessageDto): Promise<{
        cancelled?: boolean | undefined;
        requestId?: string | undefined;
        conversationId: string;
        reply: string;
        toolsUsed: string[];
        suggestions: string[];
    }>;
    private assertAiAccessAllowed;
}
