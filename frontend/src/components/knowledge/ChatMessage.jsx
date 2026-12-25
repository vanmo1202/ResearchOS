/**
 * Hiển thị một tin nhắn trong hội thoại AI Research Chat.
 *
 * Cải tiến chính:
 * - Bọc React.memo để không render lại toàn bộ tin nhắn Markdown/KaTeX khi người dùng gõ câu hỏi mới.
 * - Hiển thị trung thực giai đoạn xử lý thật từ backend (không tạo tiến trình giả).
 * - Phân biệt rõ bằng nhãn giữa câu trả lời có trích dẫn nguồn, kiến thức nền bổ sung,
 *   thiếu bằng chứng hoặc ngoài phạm vi nghiên cứu.
 * - Hỗ trợ nút sao chép nhanh câu trả lời và nút thử lại khi lượt trước thất bại.
 */

import { memo } from 'react';
import RichContentRenderer from '../ui/RichContentRenderer';
import CopyButton from '../ui/CopyButton';
import CitationCard from './CitationCard';

// Nhãn tiếng Việt tương ứng với từng giai đoạn xử lý thực tế ở backend
const PROCESSING_STAGES = {
  retrieving: 'Đang tìm kiếm dữ liệu trong nghiên cứu và PDF...',
  planning: 'Đang hiểu câu hỏi và tạo truy vấn...',
  searching: 'Đang tìm Internet bằng Tavily...',
  reading: 'Đang đọc và lọc nội dung nguồn...',
  answering: 'Đang tổng hợp câu trả lời và kiểm tra trích dẫn...',
  validating: 'Đang xác minh trích dẫn và quyền truy cập...',
};

/**
 * Xác định nhãn phân loại độ tin cậy cho câu trả lời hoàn tất của Trợ lý AI.
 */
function getAssistantBadge(message, citationCount) {
  if (message.role !== 'assistant' || message.status !== 'complete') {
    return null;
  }

  const outcome = message.research?.outcome;
  const strategy = message.research?.strategy;

  if (outcome === 'out_of_scope') {
    return { label: 'Ngoài phạm vi nghiên cứu', tone: 'neutral' };
  }
  if (citationCount > 0) {
    return { label: `Có trích dẫn nguồn (${citationCount})`, tone: 'verified' };
  }
  if (outcome === 'explanation' || strategy === 'RESEARCH_EXPLANATION') {
    return { label: 'Kiến thức nền bổ sung', tone: 'background' };
  }
  if (outcome === 'insufficient_evidence') {
    return { label: 'Chưa đủ bằng chứng', tone: 'warning' };
  }
  return null;
}

function ChatMessage({ message, onRetry }) {
  const citations = message.citations || [];
  const isAssistant = message.role === 'assistant';
  const isPending = message.status === 'pending';
  const isFailed = message.status === 'failed';
  const canCopy = isAssistant && message.status === 'complete' && Boolean(message.content);
  const badge = getAssistantBadge(message, citations.length);

  const stageLabel = PROCESSING_STAGES[message.research?.stage] || 'Đang trả lời…';
  const failedStageLabel = PROCESSING_STAGES[message.research?.failedStage] || 'Kiểm tra nguồn';

  return (
    <article className={`chat-message ${message.role}`}>
      <div className="ro-chat-msg-head">
        <strong>{message.role === 'user' ? 'Bạn' : 'Trợ lý AI'}</strong>
        <div className="ro-chat-msg-meta">
          {badge && <span className={`ro-chat-trust-badge is-${badge.tone}`}>{badge.label}</span>}
          {canCopy && <CopyButton text={message.content} label="Sao chép câu trả lời" />}
        </div>
      </div>

      <div className="chat-content">
        {isPending ? (
          <p role="status" className="ro-chat-pending-status">
            {stageLabel}
          </p>
        ) : (
          <RichContentRenderer>{message.content || 'Chưa thể trả lời.'}</RichContentRenderer>
        )}
      </div>

      {message.research?.mode === 'auto' && isAssistant && (
        <div className="ro-auto-research-note">
          {message.research.searchStatus === 'sources_ready' && !message.research.cached && (
            <p>
              {isFailed
                ? 'Đã đọc nguồn web; bước trả lời chưa hoàn tất.'
                : 'Đã tìm Internet và kiểm tra nội dung nguồn.'}
            </p>
          )}
          {!message.research.searchStatus &&
            message.research.searched &&
            message.status === 'complete' &&
            citations.length > 0 && <p>Đã tìm Internet và kiểm tra nội dung nguồn.</p>}
          {message.research.cached && (
            <p>Dùng bản nguồn đã kiểm tra trong 30 phút gần đây (tiết kiệm lượt tìm kiếm).</p>
          )}
          {message.research.mock && (
            <p>Chế độ mô phỏng: đây không phải kết quả nghiên cứu Internet thật.</p>
          )}
          {message.research.searchFailures?.map((failure) => (
            <p key={`${failure.code}-${failure.stage}`}>{failure.message}</p>
          ))}
          {!message.research.searchFailures?.length &&
            message.research.warnings?.includes('SEARCH_UNAVAILABLE') && (
              <p>Chưa thể tìm Internet. Câu trả lời chỉ dựa trên nguồn còn khả dụng.</p>
            )}
          {message.research.warnings?.includes('NO_RELEVANT_WEB_SOURCES') && (
            <p>Không tìm được nguồn web đủ phù hợp; không dùng kết quả sai chủ đề.</p>
          )}
        </div>
      )}

      {isFailed && (
        <p role="status" className="ro-chat-error-meta">
          {message.research?.error
            ? `Mã lỗi: ${message.research.error.code} · Bước: ${failedStageLabel}`
            : 'Lượt trả lời thất bại. Bạn có thể gửi lại câu hỏi bằng thao tác thủ công.'}
        </p>
      )}

      {onRetry && (
        <button type="button" className="button button-secondary" onClick={onRetry}>
          Thử lại câu hỏi
        </button>
      )}

      {citations.length > 0 && (
        <div className="ro-chat-msg-citations">
          <div className="ro-chat-msg-citations-title">
            Nguồn của câu trả lời này ({citations.length})
          </div>
          {citations.map((citation, index) => (
            <CitationCard key={`${citation.referenceId}-${index}`} citation={citation} />
          ))}
        </div>
      )}
    </article>
  );
}

export default memo(ChatMessage);
