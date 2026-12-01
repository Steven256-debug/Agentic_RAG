"use client";

import { useState, useEffect } from "react";
import Sidebar from "@/components/Sidebar";
import ChatArea from "@/components/ChatArea";
import { ChatSession, Message } from "@/lib/types";
import { getApiUrl } from "@/lib/api";

// Must not exceed the backend's ChatMessage.content max_length (api.py), otherwise
// a single long answer makes every follow-up in that chat fail with HTTP 422.
const MAX_HISTORY_CHARS = 6000;
const HISTORY_TURNS = 6;

export default function Home() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isWarmingUp, setIsWarmingUp] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isDesktopRailOpen, setIsDesktopRailOpen] = useState(true);
  const [isTemporary, setIsTemporary] = useState(false);
  const [lastOptions, setLastOptions] = useState({ corrective: false, routing: false });

  useEffect(() => {
    try {
      const saved = localStorage.getItem("complygh_sessions");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // eslint-disable-next-line react-hooks/set-state-in-effect
          setSessions(parsed);
          setCurrentSessionId(parsed[0].id);
        }
      }
    } catch (e) {
      console.error("Failed to parse sessions", e);
    }
  }, []);

  // Pre-warm the backend as soon as the page loads so cold start
  // happens silently in the background, not on the user's first query.
  useEffect(() => {
    const apiUrl = getApiUrl();
    // Fire-and-forget: just wake the server up, ignore errors
    fetch(`${apiUrl}/ping`, { method: "GET" }).catch(() => { });
  }, []);

  const persistSessions = (list: ChatSession[]) => {
    try {
      const permanentSessions = list.filter(s => !s.isTemporary);
      localStorage.setItem("complygh_sessions", JSON.stringify(permanentSessions));
    } catch (e) {
      // Quota exceeded / storage blocked (private mode): keep working in memory.
      console.error("Failed to persist sessions", e);
    }
  };

  // Always derive from the latest state. handleSendMessage awaits a network call,
  // so a captured `sessions` snapshot would overwrite deletes/edits made meanwhile.
  const updateSessions = (updater: (prev: ChatSession[]) => ChatSession[]) => {
    setSessions((prev) => {
      const next = updater(prev);
      persistSessions(next);
      return next;
    });
  };


  const handleNewChat = () => {
    setCurrentSessionId(null);
    setIsSidebarOpen(false); // close sidebar on mobile after action
  };

  const handleDeleteSession = (id: string) => {
    const newSessions = sessions.filter((s) => s.id !== id);
    updateSessions((prev) => prev.filter((s) => s.id !== id));
    if (currentSessionId === id) {
      setCurrentSessionId(newSessions.length > 0 ? newSessions[0].id : null);
    }
  };

  const currentSession = sessions.find((s) => s.id === currentSessionId);
  const currentMessages = currentSession ? currentSession.messages : [];

  const handleSendMessage = async (
    content: string,
    corrective: boolean,
    routing: boolean,
    isRetry = false,
  ) => {
    setError(null);
    setIsWarmingUp(false);
    setLastOptions({ corrective, routing });

    const userMsg: Message = { role: "user", content };
    const existing = currentSessionId
      ? sessions.find((s) => s.id === currentSessionId)
      : undefined;
    const sessionId: string = existing ? existing.id : crypto.randomUUID();
    let priorMessages: Message[];

    if (!existing) {
      const newSession: ChatSession = {
        id: sessionId,
        title: content.length > 30 ? content.slice(0, 30) + "…" : content,
        messages: [userMsg],
        updatedAt: Date.now(),
        isTemporary,
      };
      priorMessages = [];
      updateSessions((prev) => [newSession, ...prev]);
      setCurrentSessionId(sessionId);
    } else {
      const last = existing.messages[existing.messages.length - 1];
      if (isRetry && last?.role === "user" && last.content === content) {
        // Retrying a failed turn: the question is already in the thread, don't add it again.
        priorMessages = existing.messages.slice(0, -1);
      } else {
        priorMessages = existing.messages;
        updateSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId
              ? { ...s, messages: [...s.messages, userMsg], updatedAt: Date.now() }
              : s,
          ),
        );
      }
    }

    setIsLoading(true);

    const apiUrl = getApiUrl();
    const history = priorMessages
      .filter((m) => m.content && m.content.trim())
      .slice(-HISTORY_TURNS)
      .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_HISTORY_CHARS) }));

    const doFetch = async (timeoutMs: number): Promise<Response> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(`${apiUrl}/ask`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question: content,
            history,
            corrective,
            routing,
            session_id: sessionId,
          }),
          signal: controller.signal,
        });
        return response;
      } finally {
        clearTimeout(timeoutId);
      }
    };

    try {
      let response: Response;

      try {
        // First attempt: 55 second timeout (enough for a warm server)
        response = await doFetch(55000);
      } catch (firstErr: unknown) {
        const e = firstErr as Error;
        if (e.name === "AbortError") {
          // Cold start detected: show warm-up notice and retry with a longer timeout
          setIsWarmingUp(true);
          try {
            response = await doFetch(90000);
          } catch (retryErr: unknown) {
            const re = retryErr as Error;
            if (re.name === "AbortError") {
              throw new Error(
                "The server is taking longer than usual to wake up (free instances sleep after inactivity). Please click Retry below to query the freshly awakened server."
              );
            }
            throw re;
          } finally {
            setIsWarmingUp(false);
          }
        } else {
          throw new Error(
            `Unable to connect to ComplyGH API (${apiUrl}). Please ensure your backend service is running.`
          );
        }
      }

      setIsWarmingUp(false);

      if (!response.ok) {
        if (response.status === 429) {
          let detail = "Gemini API daily quota limit reached. Please try again later.";
          try {
            const d = await response.json();
            if (d && d.detail) detail = d.detail;
          } catch { }
          throw new Error(detail);
        }
        let errorMessage = "Failed to connect to the server.";
        try {
          const errorData = await response.json();
          if (errorData && errorData.detail) {
            errorMessage = typeof errorData.detail === "string"
              ? errorData.detail
              : errorData.detail.message ?? errorMessage;
          }
        } catch { }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      const assistantMsg: Message = {
        role: "assistant",
        content: data.answer,
        sources: data.sources,
        latencySec:
          typeof data.latency_sec === "number" ? data.latency_sec : undefined,
        routedTo:
          Array.isArray(data.routed_to) && data.routed_to.length > 0
            ? data.routed_to
            : undefined,
        rewrittenQuery: data.rewritten_query || undefined,
        reformulatedQuery: data.reformulated_query || undefined,
      };

      // Functional update: if the user deleted this chat while waiting, it stays deleted.
      updateSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, messages: [...s.messages, assistantMsg], updatedAt: Date.now() }
            : s,
        ),
      );

    } catch (err: unknown) {
      const e = err as Error;
      setError(e.message || "An unexpected error occurred.");
    } finally {
      setIsLoading(false);
      setIsWarmingUp(false);
    }
  };

  return (
    <div className="flex h-[100dvh] w-full overflow-x-clip bg-paper text-ink">
      <Sidebar
        sessions={sessions}
        currentSessionId={currentSessionId}
        onSelectSession={(id) => {
          setCurrentSessionId(id);
          setIsSidebarOpen(false);
        }}
        onNewChat={handleNewChat}
        onDeleteSession={handleDeleteSession}
        isSidebarOpen={isSidebarOpen}
        setIsSidebarOpen={setIsSidebarOpen}
        isDesktopRailOpen={isDesktopRailOpen}
        setIsDesktopRailOpen={setIsDesktopRailOpen}
        isTemporary={isTemporary}
        setIsTemporary={setIsTemporary}
      />
      <ChatArea
        messages={currentMessages}
        currentSessionTitle={currentSession?.title ?? null}
        isTemporary={isTemporary}
        isDesktopRailOpen={isDesktopRailOpen}
        onToggleDesktopRail={() => setIsDesktopRailOpen((prev) => !prev)}
        onSendMessage={handleSendMessage}
        isLoading={isLoading}
        isWarmingUp={isWarmingUp}
        error={error}
        onRetry={() => {
          const lastUserMessage = currentMessages.slice().reverse().find((m) => m.role === "user");
          if (lastUserMessage) {
            handleSendMessage(
              lastUserMessage.content,
              lastOptions.corrective,
              lastOptions.routing,
              true,
            );
          }
        }}
        onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
        onNewChat={handleNewChat}
      />
    </div>
  );
}
