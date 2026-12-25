/**
 * Khung giao diện hội thoại chính của AI Research Chat.
 *
 * Nhiệm vụ chính:
 * - Gửi câu hỏi kèm `clientToken` (idempotency) để chống gửi trùng tin nhắn.
 * - Không làm mất nội dung người dùng đã gõ khi request thất bại; cung cấp nút thử lại
 *   cùng mã lượt hoặc nút nhập câu hỏi khác.
 * - Đảm bảo gõ tiếng Việt (IME composition) không bị gửi nhầm khi nhấn Enter.
 * - Quản lý đính kèm PDF, bật/tắt tìm kiếm Internet, tải lịch sử cũ và hiển thị danh sách nguồn trích dẫn.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, RefreshCw, Send, Sparkles, Paperclip } from 'lucide-react';
import useKnowledge, { pollMessages, pollDocuments } from '../../hooks/useKnowledge';
import { knowledgeApi, resourcePath } from '../../services/knowledgeApi';
import ChatMessage from './ChatMessage';
import Button from '../ui/Button';
import ErrorMessage from '../ui/ErrorMessage';

const MAX_ATTACHED_DOCUMENTS = 12;
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const HISTORY_PAGE_SIZE = 100;

/**
 * Định dạng nhãn trạng thái xử lý của một tài liệu PDF đính kèm.
 */
function getAttachmentStatusLabel(doc) {
  if (!doc) {
    return 'Đang xử lý…';
  }
  if (doc.status === 'ready') {
    return 'Sẵn sàng';
  }
  if (doc.status === 'failed') {
    return 'Xử lý thất bại — mở tài liệu để thử lại';
  }
  return 'Đang xử lý…';
}

export default function ChatPanel({
  chatId,
  session,
  onEnsureChat,
  onCreated,
  initialDocumentIds = [],
  draftPrompt = '',
  onDraftApplied,
}) {
  const path = chatId ? `${resourcePath('chats', chatId)}/messages` : null;
  const [busy, setBusy] = useState(false);
  const result = useKnowledge(path, busy ? true : pollMessages);

  const fileInput = useRef(null);
  const scrollArea = useRef(null);
  const followBottom = useRef(true);
  const uploadLock = useRef(false);
  const settingsLock = useRef(false);
  const sendLock = useRef(false);
  const pendingTurn = useRef(null);
  const historyLock = useRef(false);

  const [uploading, setUploading] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [internet, setInternet] = useState(session ? Boolean(session.internet_enabled) : true);
  const [uploadError, setUploadError] = useState(null);
  const [attached, setAttached] = useState(() =>
    session ? JSON.parse(session.document_ids_json) : initialDocumentIds,
  );
  const [notice, setNotice] = useState('');
  const [older, setOlder] = useState([]);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState(null);
  const [historyEnd, setHistoryEnd] = useState(false);
  const [question, setQuestion] = useState('');
  const [error, setError] = useState(null);

  const documents = useKnowledge(attached.length ? '/documents' : null, pollDocuments);
  const config = useKnowledge('/knowledge/config');

  const pending = Boolean(result.data?.some((message) => message.status === 'pending'));

  const attachments = useMemo(
    () => attached.map((id) => documents.data?.find((doc) => doc.id === id)),
    [attached, documents.data],
  );

  const documentsBlocked =
    attached.length > 0 &&
    (documents.loading ||
      documents.error ||
      attachments.some((doc) => !doc || doc.status !== 'ready'));

  // Khi người dùng bấm vào một câu hỏi gợi ý từ DocumentChatPage, điền sẵn vào ô nhập
  useEffect(() => {
    if (!draftPrompt) {
      return;
    }
    setQuestion(draftPrompt);
    onDraftApplied?.();
  }, [draftPrompt, onDraftApplied]);

  // Đặt lại trạng thái cục bộ khi chuyển sang phiên chat khác
  useEffect(() => {
    setQuestion('');
    setError(null);
    pendingTurn.current = null;
    setNotice('');
    setOlder([]);
    setHistoryEnd(false);
    setHistoryError(null);
  }, [chatId]);

  // Đồng bộ trạng thái lượt gửi vừa rồi nếu phản hồi HTTP bị rớt mạng nhưng backend đã hoàn tất
  useEffect(() => {
    const submitted = pendingTurn.current;
    if (!submitted) {
      return;
    }
    const reply = result.data?.find(
      (message) => message.turn_id === submitted.token && message.role === 'assistant',
    );
    if (reply && reply.status !== 'pending') {
      pendingTurn.current = null;
      setError(null);
      if (reply.status === 'complete') {
        setQuestion((current) => (current === submitted.content ? '' : current));
        setNotice('Đã xác nhận lượt trả lời trong lịch sử.');
      } else {
        setNotice(
          reply.research?.error?.message || 'Lượt trước đã thất bại. Bạn có thể chủ động gửi lại.',
        );
      }
    }
  }, [result.data]);

  // Hợp nhất tin nhắn cũ đã phân trang và tin nhắn mới nhất theo đúng thứ tự vị trí
  const messages = useMemo(() => {
    const byId = new Map();
    for (const message of older) {
      byId.set(message.id, message);
    }
    for (const message of result.data || []) {
      byId.set(message.id, message);
    }
    return [...byId.values()].sort((a, b) => a.position - b.position);
  }, [older, result.data]);

  // Tự cuộn xuống cuối khi có tin nhắn mới (chỉ khi người dùng đang ở gần cuối khung chat)
  useEffect(() => {
    const area = scrollArea.current;
    if (area && followBottom.current) {
      area.scrollTop = area.scrollHeight;
    }
  }, [messages.length, busy]);

  // Tổng hợp danh sách nguồn trích dẫn duy nhất của cả hội thoại cho cột bên cạnh
  const citations = useMemo(() => {
    const unique = new Map();
    for (const message of messages) {
      for (const citation of message.citations || []) {
        const key = JSON.stringify([
          citation.referenceId,
          citation.documentId,
          citation.sourceId,
          citation.page,
        ]);
        if (!unique.has(key)) {
          unique.set(key, citation);
        }
      }
    }
    return [...unique.values()];
  }, [messages]);

  /**
   * Cập nhật tùy chọn phiên chat (bật/tắt Internet hoặc thay đổi danh sách PDF đính kèm).
   */
  async function updatePreferences(body) {
    if (settingsLock.current || busy || pending || uploading) {
      return;
    }
    settingsLock.current = true;
    setSettingsBusy(true);
    setUploadError(null);
    try {
      const id = chatId || (await onEnsureChat());
      const updated = await knowledgeApi(`/chats/${encodeURIComponent(id)}/preferences`, {
        method: 'PATCH',
        body,
      });
      setAttached(JSON.parse(updated.document_ids_json));
      setInternet(Boolean(updated.internet_enabled));
      if (!chatId) {
        onCreated?.(id);
      }
    } catch (err) {
      setUploadError(err);
    } finally {
      settingsLock.current = false;
      setSettingsBusy(false);
    }
  }

  /**
   * Tải lên 1 tệp PDF, gắn vào nghiên cứu hiện tại và cập nhật vào phiên chat.
   */
  async function uploadPdf(file) {
    if (
      !file ||
      uploadLock.current ||
      settingsLock.current ||
      sendLock.current ||
      pending ||
      attached.length >= MAX_ATTACHED_DOCUMENTS
    ) {
      return;
    }

    const maxBytes = config.data?.maxUploadBytes || DEFAULT_MAX_UPLOAD_BYTES;
    if (!/\.pdf$/i.test(file.name) || file.size > maxBytes) {
      setUploadError(new Error('Chọn PDF trong giới hạn dung lượng cho phép.'));
      return;
    }

    uploadLock.current = true;
    setUploading(true);
    setUploadError(null);
    let uploadedDoc = null;

    try {
      const id = chatId || (await onEnsureChat());
      const persisted = await knowledgeApi(`/chats/${encodeURIComponent(id)}`);
      if (!persisted.request_id) {
        throw new Error('Chọn nghiên cứu trước khi tải PDF.');
      }

      const formData = new FormData();
      formData.append('file', file);
      const uploadedResult = await knowledgeApi('/documents', { method: 'POST', body: formData });
      uploadedDoc = uploadedResult.document;

      await knowledgeApi(`/research/${encodeURIComponent(persisted.request_id)}/documents`, {
        method: 'POST',
        body: { documentId: uploadedDoc.id },
      });

      const nextDocIds = [...new Set([...JSON.parse(persisted.document_ids_json), uploadedDoc.id])];
      const updated = await knowledgeApi(`/chats/${encodeURIComponent(id)}/preferences`, {
        method: 'PATCH',
        body: { documentIds: nextDocIds },
      });

      setAttached(JSON.parse(updated.document_ids_json));
      documents.reload();
      if (!chatId) {
        onCreated?.(id);
      }
    } catch (err) {
      const message = uploadedDoc
        ? `PDF đã lưu trong thư viện nhưng chưa gắn vào hội thoại: ${err.message}`
        : err.message;
      setUploadError(new Error(message));
    } finally {
      uploadLock.current = false;
      setUploading(false);
      if (fileInput.current) {
        fileInput.current.value = '';
      }
    }
  }

  /**
   * Gửi câu hỏi tới backend với mã clientToken chống gửi trùng.
   * Nếu thất bại, giữ nguyên nội dung trong ô nhập để người dùng có thể thử lại ngay.
   */
  const sendMessage = useCallback(
    async (event, retryContent) => {
      event?.preventDefault?.();
      const content = (retryContent ?? question).trim();
      if (
        sendLock.current ||
        uploading ||
        settingsBusy ||
        pending ||
        documentsBlocked ||
        !content
      ) {
        return;
      }

      if (retryContent !== undefined) {
        pendingTurn.current = null;
        setQuestion(content);
      }
      if (pendingTurn.current && pendingTurn.current.content !== content) {
        return;
      }

      if (!pendingTurn.current) {
        pendingTurn.current = { content, token: crypto.randomUUID() };
      }

      const submitted = pendingTurn.current;
      sendLock.current = true;
      setBusy(true);
      setNotice('');
      setError(null);

      let submittedChatId = null;
      try {
        submittedChatId = chatId || (await onEnsureChat());
        await knowledgeApi(`/chats/${encodeURIComponent(submittedChatId)}/messages`, {
          method: 'POST',
          body: { content: submitted.content, clientToken: submitted.token },
        });
        setQuestion('');
        pendingTurn.current = null;
      } catch (err) {
        setError(err);
      } finally {
        sendLock.current = false;
        setBusy(false);
        result.reload();
        if (!chatId && submittedChatId) {
          onCreated?.(submittedChatId);
        }
      }
    },
    [
      chatId,
      documentsBlocked,
      onCreated,
      onEnsureChat,
      pending,
      question,
      result,
      settingsBusy,
      uploading,
    ],
  );

  /**
   * Tải thêm tối đa 100 tin nhắn cũ hơn bằng con trỏ `before` (hỗ trợ hội thoại dài).
   */
  async function loadOlderMessages() {
    if (historyLock.current || messages.length === 0 || !path) {
      return;
    }
    historyLock.current = true;
    setHistoryBusy(true);
    setHistoryError(null);
    try {
      const batch = await knowledgeApi(`${path}?before=${messages[0].position}`);
      setOlder((previous) => [...batch, ...previous]);
      setHistoryEnd(batch.length < HISTORY_PAGE_SIZE);
    } catch (err) {
      setHistoryError(err);
    } finally {
      historyLock.current = false;
      setHistoryBusy(false);
    }
  }

  /**
   * Hủy trạng thái lỗi của lượt gửi trước để người dùng tự do sửa hoặc nhập câu hỏi mới
   * mà không bị mất nội dung đang có trong ô nhập.
   */
  function clearFailedTurnDraft() {
    pendingTurn.current = null;
    setError(null);
    setNotice('');
  }

  const activePendingMessage = messages.find((message) => message.status === 'pending');

  return (
    <div
      className="ro-chat-workspace unified-chat-panel"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        if (event.dataTransfer.files.length === 1) {
          uploadPdf(event.dataTransfer.files[0]);
        } else {
          setUploadError(new Error('Chọn một PDF mỗi lần.'));
        }
      }}
    >
      <section className="chat-panel" aria-label="Hội thoại">
        <div className="ro-chat-panel-bar">
          <h2>
            <Sparkles size={16} /> Trợ lý nghiên cứu
          </h2>
          <button
            type="button"
            className="ro-icon-btn"
            onClick={result.reload}
            aria-label="Làm mới hội thoại"
          >
            <RefreshCw size={17} />
          </button>
        </div>

        {session?.auto_research !== 0 && (
          <label className="unified-web-preference">
            <input
              type="checkbox"
              checked={internet}
              disabled={busy || pending || uploading || settingsBusy}
              onChange={(event) => updatePreferences({ internetEnabled: event.target.checked })}
            />{' '}
            Cho phép tìm nguồn web khi cần
          </label>
        )}

        <ErrorMessage error={result.error || error} />
        {notice && <p role="status">{notice}</p>}
        {result.paused && (
          <p role="status">Đã dừng theo dõi tự động. Làm mới hội thoại để kiểm tra lượt trả lời.</p>
        )}

        {error && (
          <div className="knowledge-actions">
            <div className="ro-chat-error-buttons">
              {pendingTurn.current && (
                <Button variant="secondary" onClick={(event) => sendMessage(event)}>
                  Thử lại lượt gửi
                </Button>
              )}
              <Button variant="secondary" onClick={result.reload}>
                Kiểm tra trạng thái lượt gửi
              </Button>
              {pendingTurn.current && (
                <Button variant="ghost" onClick={clearFailedTurnDraft}>
                  Sửa câu hỏi khác
                </Button>
              )}
            </div>
            <p>
              Không tự gửi lại. Nếu thử lại, hệ thống dùng cùng mã lượt để tránh trả lời trùng và
              giữ nguyên nội dung bạn đã nhập.
            </p>
          </div>
        )}

        {busy && !activePendingMessage && <p role="status">Đang xử lý câu hỏi…</p>}
        {result.loading && <p role="status">Đang tải hội thoại...</p>}

        {!result.loading && !result.data?.length && (
          <div className="ro-empty">
            <BookOpen size={30} />
            <h3>Bạn muốn hiểu rõ điều gì về nghiên cứu?</h3>
            <p>
              Hỏi về khái niệm, kết luận, bằng chứng hoặc đính kèm PDF liên quan. Enter để gửi,
              Shift+Enter để xuống dòng.
            </p>
          </div>
        )}

        {!historyEnd && (older.length > 0 || result.data?.length === HISTORY_PAGE_SIZE) && (
          <Button variant="ghost" onClick={loadOlderMessages} disabled={historyBusy}>
            Tải tin nhắn cũ
          </Button>
        )}
        <ErrorMessage error={historyError} />

        <div
          className="chat-messages"
          ref={scrollArea}
          onScroll={(event) => {
            const element = event.currentTarget;
            followBottom.current =
              element.scrollHeight - element.scrollTop - element.clientHeight < 100;
          }}
          aria-live="polite"
        >
          {messages.map((message) => {
            const canRetryMessage =
              message.role === 'assistant' && message.status === 'failed' && !busy && !pending;
            const handleRetry = canRetryMessage
              ? (event) => {
                  const original = messages.find(
                    (candidate) =>
                      candidate.role === 'user' && candidate.turn_id === message.turn_id,
                  );
                  if (original) {
                    sendMessage(event, original.content);
                  }
                }
              : undefined;

            return <ChatMessage key={message.id} message={message} onRetry={handleRetry} />;
          })}
        </div>

        <ErrorMessage error={uploadError || documents.error} />
        <div className="unified-attachments" aria-live="polite">
          {uploading && <p role="status">Đang tải PDF…</p>}
          {attached.map((id, index) => {
            const doc = attachments[index];
            return (
              <span key={id}>
                <a href={`/documents/${encodeURIComponent(id)}`}>{doc?.filename || 'PDF'}</a>
                {' · '}
                {getAttachmentStatusLabel(doc)}
                <button
                  type="button"
                  aria-label={`Bỏ đính kèm ${doc?.filename || 'PDF'}`}
                  disabled={busy || pending || uploading || settingsBusy}
                  onClick={() =>
                    updatePreferences({ documentIds: attached.filter((value) => value !== id) })
                  }
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>

        <form className="ro-chat-composer" onSubmit={sendMessage}>
          <input
            ref={fileInput}
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            tabIndex={-1}
            onChange={(event) => uploadPdf(event.target.files?.[0])}
          />
          <Button
            type="button"
            variant="secondary"
            aria-label="Đính kèm PDF"
            disabled={
              busy ||
              pending ||
              uploading ||
              settingsBusy ||
              attached.length >= MAX_ATTACHED_DOCUMENTS
            }
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip size={18} />
          </Button>
          <label className="sr-only" htmlFor="ro-chat-question">
            Câu hỏi
          </label>
          <textarea
            id="ro-chat-question"
            required
            maxLength={2000}
            rows={2}
            placeholder="Nhập câu hỏi tiếp theo..."
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              // Tôn trọng bộ gõ tiếng Việt (IME composition) để không gửi nhầm khi đang gõ dấu
              const isImeComposing = event.nativeEvent.isComposing || event.keyCode === 229;
              if (event.key === 'Enter' && !event.shiftKey && !isImeComposing) {
                event.preventDefault();
                event.currentTarget.form.requestSubmit();
              }
            }}
            disabled={busy || pending || (Boolean(error) && Boolean(pendingTurn.current))}
          />
          <Button
            type="submit"
            aria-label="Gửi câu hỏi"
            loading={busy}
            disabled={
              busy ||
              pending ||
              uploading ||
              settingsBusy ||
              documentsBlocked ||
              Boolean(result.error)
            }
          >
            <Send size={16} />
            <span>Gửi</span>
          </Button>
        </form>
      </section>

      {citations.length > 0 && (
        <aside className="ro-chat-sources" aria-label="Nguồn trích dẫn">
          <h2>Nguồn trích dẫn ({citations.length})</h2>
          {citations.map((citation, index) => {
            const page = citation.page || citation.pageNumber;
            const documentId = citation.documentId || citation.document_id;
            const sourceId = citation.sourceId || citation.source_id;
            let href = null;
            if (documentId) {
              href = `/documents/${encodeURIComponent(documentId)}${page ? `?page=${encodeURIComponent(page)}` : ''}`;
            } else if (citation.url && /^https?:\/\//i.test(citation.url)) {
              href = citation.url;
            }

            return (
              <div
                key={`${citation.referenceId || documentId || sourceId || 'citation'}-${index}`}
                className="ro-citation-summary"
              >
                <strong>
                  {citation.title ||
                    citation.documentName ||
                    citation.referenceId ||
                    `Nguồn ${index + 1}`}
                </strong>
                <p>
                  {page ? `Trang ${page} · ` : ''}
                  {citation.quote || citation.text || 'Trích dẫn đã được lưu cùng câu trả lời.'}
                </p>
                {href && (
                  <a
                    href={href}
                    rel="noopener noreferrer"
                    target={documentId ? undefined : '_blank'}
                  >
                    {documentId ? 'Mở tài liệu' : 'Mở nguồn'}
                  </a>
                )}
              </div>
            );
          })}
        </aside>
      )}
    </div>
  );
}
