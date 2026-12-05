import { defineChannel, GET, POST } from "eve/channels";
import { busyRoute, conversationResetRoute } from "@lares/agent-kit/conversation-route";
export default defineChannel({routes:[POST("/lares/runtime/conversations/reset",conversationResetRoute),GET("/lares/runtime/busy",busyRoute)]});
