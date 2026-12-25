/**
 * Trang AI Research Chat — gắn hội thoại với một nghiên cứu cụ thể và hiển thị lịch sử phiên chat.
 *
 * Nhiệm vụ chính:
 * - Cho phép chọn nghiên cứu, tạo phiên chat mới hoặc mở lại phiên chat cũ.
 * - Hỗ trợ gợi ý câu hỏi bấm chọn nhanh điền vào ô nhập.
 * - Bảo toàn khả năng đọc lại các hội thoại legacy (không gắn request_id).
 */

import { useCallback, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Plus, MessageSquareText } from 'lucide-react';
import useKnowledge from '../hooks/useKnowledge';
import { knowledgeApi } from '../services/knowledgeApi';
import ChatPanel from '../components/knowledge/ChatPanel';
import ChatMessage from '../components/knowledge/ChatMessage';
import Button from '../components/ui/Button';
import ErrorMessage from '../components/ui/ErrorMessage';
import '../styles/unified-chat.css';

const SUGGESTED_QUESTIONS = [
  'Giải thích rõ hơn kết luận chính của nghiên cứu này',
  'Nguồn nào hỗ trợ nhận định quan trọng nhất?',
  'Cho ví dụ dễ hiểu hơn về khái niệm chính',
  'Có bằng chứng nào còn thiếu hoặc chưa xác minh không?',
];

export default function DocumentChatPage() {
  const { chatId, requestId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const current = useKnowledge(chatId ? `/chats/${encodeURIComponent(chatId)}` : null);
  const selected =
    current.data?.request_id || (!chatId ? requestId || params.get('researchId') : null);
  const researches = useKnowledge('/research');
  const research = useKnowledge(selected ? `/research/${encodeURIComponent(selected)}` : null);
  const chats = useKnowledge(
    selected ? `/research/${encodeURIComponent(selected)}/chats` : '/chats',
  );

  const isLegacyChat = Boolean(chatId && current.data && !current.data.request_id);
  const oldMessages = useKnowledge(
    isLegacyChat ? `/chats/${encodeURIComponent(chatId)}/messages` : null,
  );

  const draftSession = useRef(null);
  const [draftPrompt, setDraftPrompt] = useState('');
  const clearDraftPrompt = useCallback(() => setDraftPrompt(''), []);

  /**
   * Tạo phiên chat mới một lần duy nhất (chống tạo trùng nếu người dùng thao tác nhanh)
   * và chuyển PDF, bộ nhớ được chọn tới API để kiểm tra quyền và nguồn.
   */
  async function ensureChat() {
    if (chatId && !isLegacyChat) {
      return chatId;
    }
    if (!selected) {
      throw new Error('Chọn nghiên cứu trước khi Chat.');
    }
    if (!draftSession.current) {
      draftSession.current = (async () => {
        const documentId = params.get('documentId');
        const memoryId = params.get('memoryId');
        if (documentId) {
          await knowledgeApi(`/research/${encodeURIComponent(selected)}/documents`, {
            method: 'POST',
            body: { documentId },
          });
        }
        return knowledgeApi(`/research/${encodeURIComponent(selected)}/chats`, {
          method: 'POST',
          body: {
            mode: 'auto',
            scope: 'combined',
            ...(documentId ? { documentIds: [documentId] } : {}),
            ...(memoryId ? { memoryIds: [memoryId] } : {}),
          },
        });
      })().catch((error) => {
        draftSession.current = null;
        throw error;
      });
    }
    return (await draftSession.current).id;
  }

  function handleSessionCreated(newChatId) {
    draftSession.current = null;
    chats.reload();
    navigate(`/research/${encodeURIComponent(selected)}/chat/${encodeURIComponent(newChatId)}`, {
      replace: true,
    });
  }

  const study = research.data?.request;

  return (
    <div className="page-enter unified-chat">
      <div className="ro-page-heading">
        <div>
          <h1>AI Research Chat</h1>
          <p>{study?.topic || 'Chọn nghiên cứu để hỏi AI về khái niệm, kết quả và bằng chứng.'}</p>
        </div>
        {selected && (
          <Button variant="secondary" to="/chat">
            Chọn nghiên cứu khác
          </Button>
        )}
      </div>

      <ErrorMessage error={current.error || research.error || researches.error} />

      {chatId && current.loading ? (
        <p role="status">Đang tải hội thoại…</p>
      ) : (
        <>
          {!selected && (
            <section className="os-panel" aria-label="Chọn nghiên cứu">
              <h2>Nghiên cứu của bạn</h2>
              {researches.loading && <p role="status">Đang tải nghiên cứu…</p>}
              <ul className="chat-session-list">
                {researches.data?.map((item) => {
                  const context = new URLSearchParams();
                  for (const key of ['documentId', 'memoryId']) {
                    const value = params.get(key);
                    if (value) context.set(key, value);
                  }
                  const query = context.size ? `?${context}` : '';
                  return (
                    <li key={item.id}>
                      <Link to={`/research/${encodeURIComponent(item.id)}/chat${query}`}>
                        {item.topic}
                      </Link>
                    </li>
                  );
                })}
              </ul>
              {!researches.loading && !researches.data?.length && (
                <p>
                  Chưa có nghiên cứu. <Link to="/workflow-1">Tạo nghiên cứu</Link>
                </p>
              )}
            </section>
          )}

          <div className="unified-chat-layout">
            <aside className="unified-chat-history" aria-label="Lịch sử hội thoại">
              {selected && (
                <Button
                  onClick={() => {
                    draftSession.current = null;
                    navigate(`/research/${encodeURIComponent(selected)}/chat`);
                  }}
                >
                  <Plus size={16} />
                  Chat mới trong nghiên cứu
                </Button>
              )}
              <ErrorMessage error={chats.error} />
              <ul className="chat-session-list">
                {chats.data?.map((item) => {
                  const targetUrl = item.request_id
                    ? `/research/${encodeURIComponent(item.request_id)}/chat/${encodeURIComponent(item.id)}`
                    : `/chat/${encodeURIComponent(item.id)}`;
                  return (
                    <li key={item.id}>
                      <Link to={targetUrl} aria-current={item.id === chatId ? 'page' : undefined}>
                        <MessageSquareText size={16} />
                        <span>
                          {item.title}
                          {!item.request_id ? ' · Lịch sử cũ' : ''}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </aside>

            <section className="unified-chat-main" aria-label="Hội thoại nghiên cứu">
              {selected && study && (!chatId || current.data) && (
                <>
                  <p className="unified-study">
                    <strong>{study.topic}</strong>
                    <br />
                    {study.goal}
                  </p>
                  {!chatId && (
                    <div className="unified-suggestions" aria-label="Câu hỏi gợi ý">
                      {SUGGESTED_QUESTIONS.map((promptText) => (
                        <button
                          key={promptText}
                          type="button"
                          className="ro-suggestion-chip"
                          onClick={() => setDraftPrompt(promptText)}
                        >
                          {promptText}
                        </button>
                      ))}
                    </div>
                  )}
                  <ChatPanel
                    key={`${selected}/${chatId || 'new'}`}
                    chatId={chatId}
                    session={current.data}
                    onEnsureChat={ensureChat}
                    onCreated={handleSessionCreated}
                    initialDocumentIds={params.get('documentId') ? [params.get('documentId')] : []}
                    draftPrompt={draftPrompt}
                    onDraftApplied={clearDraftPrompt}
                  />
                </>
              )}

              {isLegacyChat && (
                <>
                  <p>
                    Hội thoại cũ được giữ để đọc lại. Chọn nghiên cứu để tạo Chat mới có ngữ cảnh.
                  </p>
                  <ErrorMessage error={oldMessages.error} />
                  {oldMessages.data?.map((message) => (
                    <ChatMessage key={message.id} message={message} />
                  ))}
                </>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
