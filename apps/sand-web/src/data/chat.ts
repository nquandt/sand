// The chat commands of a session as mutations, and the session stream that writes into the query cache.
import { sessionChatApi } from "@sand/ui-session/lib/mutations.ts";
import { api } from "@/api.ts";
import { queryClient } from "./query-client.ts";

export const chatApi = sessionChatApi(api, queryClient);
