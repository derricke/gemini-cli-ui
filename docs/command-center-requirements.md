# Command Center UI - Product Requirements & User Flows

## 1. Overview
The Command Center UI is an Executive Assistant interface for the `gemini` CLI. It provides a centralized dashboard for users to interact with the AI, manage sessions, view workspace integrations (like agenda and emails), and safely execute tools with a human-in-the-loop confirmation mechanism.

## 2. Functional Requirements

### 2.1. Chat Interface
- **FR-1.1 Streaming Responses:** The chat interface must support real-time streaming of AI responses to reduce perceived latency.
- **FR-1.2 Markdown Support:** The chat must render Markdown, including code blocks, lists, and bold/italic text.
- **FR-1.3 Input Area:** A text input area for the user to type commands or queries, supporting multi-line input and Enter-to-send (with Shift+Enter for new lines).
- **FR-1.4 Message History:** Display a scrollable history of the current session's messages (user and AI).

### 2.2. Tool Execution Interception (Human-in-the-loop)
- **FR-2.1 Interception Mechanism:** When the AI attempts to execute a tool (e.g., file modification, shell command), the execution must be paused.
- **FR-2.2 Confirmation Prompt:** A UI prompt must appear displaying the tool name, intended action, and parameters (e.g., file path, command string).
- **FR-2.3 Action Buttons:** The prompt must provide clear "Confirm" (Approve) and "Deny" (Reject) buttons.
- **FR-2.4 Feedback Loop:**
  - If confirmed, the tool executes, and the result is sent back to the AI.
  - If denied, the tool execution is aborted, and a "User denied tool execution" message is sent back to the AI, allowing it to adjust its strategy.
- **FR-2.5 Security:** Destructive actions must be clearly highlighted in the confirmation prompt.

### 2.3. Workspace Integration View
- **FR-3.1 Data Source:** Widgets must populate data from local JSON files (e.g., `agenda.json`, `emails.json`).
- **FR-3.2 Agenda Widget:** Display upcoming meetings/events, including time, title, and participants.
- **FR-3.3 Email Widget:** Display recent or unread emails, including sender, subject, and a brief snippet.
- **FR-3.4 Auto-Refresh:** The widgets should periodically poll the JSON files for updates or use file system watchers to update the UI dynamically.

### 2.4. Session Management
- **FR-4.1 Save Session:** Users must be able to save the current chat history and context to a file.
- **FR-4.2 Load Session:** Users must be able to load a previously saved session to resume context.
- **FR-4.3 Clear Session:** A button to clear the current chat history and start a fresh session.
- **FR-4.4 Session Indicator:** The UI should display the name or status of the currently active session.

## 3. Core User Flows

### 3.1. Standard Chat Flow
1. User opens the Command Center UI.
2. User types a query in the input area and presses Enter.
3. The input is displayed in the chat history.
4. The AI processes the query and streams the response back to the UI.
5. The user reads the response and can continue the conversation.

### 3.2. Tool Execution Flow (Human-in-the-loop)
1. User asks the AI to perform an action (e.g., "Delete the temp folder").
2. AI determines it needs to use the `run_shell_command` tool with `rm -rf temp`.
3. The UI intercepts the tool call before execution.
4. A modal or inline prompt appears: "AI wants to run: `rm -rf temp`. [Confirm] [Deny]".
5. **Branch A (Confirm):**
   - User clicks "Confirm".
   - The command executes.
   - The result (success/error) is sent to the AI.
   - AI streams a confirmation message to the user ("Temp folder deleted.").
6. **Branch B (Deny):**
   - User clicks "Deny".
   - The execution is blocked.
   - The UI sends a rejection signal to the AI.
   - AI streams an acknowledgment ("Understood, I have cancelled the deletion.").

### 3.3. Workspace Integration Flow
1. User opens the Command Center UI.
2. The UI reads `agenda.json` and `emails.json` from the designated workspace directory.
3. The Agenda widget populates with today's schedule.
4. The Email widget populates with the top 5 unread emails.
5. If an external process updates `agenda.json`, the UI detects the change and updates the widget automatically without requiring a page reload.

### 3.4. Session Management Flow
1. User has an ongoing conversation with valuable context.
2. User clicks "Save Session".
3. UI prompts for a session name (or auto-generates one) and saves the state to disk.
4. User clicks "Clear Session". The chat history is wiped.
5. User clicks "Load Session" and selects the previously saved session.
6. The chat history is restored, and the user can continue the conversation from where they left off.
