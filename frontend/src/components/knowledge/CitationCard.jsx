/**
 * Thẻ hiển thị một nguồn trích dẫn đính kèm dưới từng câu trả lời của Trợ lý AI.
 *
 * Nhiệm vụ:
 * - Hiển thị nhãn trích dẫn ([1], [2]...), tên nguồn và đoạn trích nguyên văn.
 * - Tạo liên kết an toàn mở đúng trang PDF, đoạn báo cáo WF01 hoặc URL web bên ngoài.
 * - Ghi rõ nguồn gốc và mức độ xác minh (bản nháp / bộ nhớ đã duyệt / thời điểm đọc nguồn).
 */

import { Link } from 'react-router-dom';

/**
 * Xác định liên kết đích và nhãn nút mở nguồn dựa theo loại bản ghi trích dẫn.
 */
function resolveCitationAction(citation) {
  if (citation.documentId) {
    return {
      kind: 'internal',
      to: `/documents/${encodeURIComponent(citation.documentId)}?page=${citation.page}`,
      label: `Mở PDF · Trang ${citation.page}`,
    };
  }

  const isResearchRecord =
    ['run_report', 'legacy_report', 'run_analysis'].includes(citation.recordType) &&
    Boolean(citation.requestId);
  if (isResearchRecord) {
    const tab = citation.recordType === 'run_analysis' ? 'evidence' : 'report';
    const targetPath = citation.runId
      ? `/research/${encodeURIComponent(citation.requestId)}/runs/${encodeURIComponent(citation.runId)}?tab=${tab}`
      : `/research/${encodeURIComponent(citation.requestId)}`;

    return {
      kind: 'internal',
      to: targetPath,
      label: citation.recordType === 'run_analysis' ? 'Mở đánh giá bằng chứng' : 'Mở đoạn báo cáo',
    };
  }

  if (/^https?:\/\//i.test(citation.url || '')) {
    return {
      kind: 'external',
      href: citation.url,
      label: 'Mở nguồn',
    };
  }

  return {
    kind: 'none',
    label: 'Nguồn không có liên kết web',
  };
}

export default function CitationCard({ citation }) {
  const action = resolveCitationAction(citation);
  const displayTitle = citation.title || citation.sourceId || citation.documentId;

  return (
    <div className="citation-card">
      <strong>
        {citation.label || 'Nguồn'} · {displayTitle}
      </strong>
      <blockquote>{citation.quote}</blockquote>

      {action.kind === 'internal' && <Link to={action.to}>{action.label}</Link>}
      {action.kind === 'external' && (
        <a href={action.href} target="_blank" rel="noopener noreferrer">
          {action.label}
        </a>
      )}
      {action.kind === 'none' && <span>{action.label}</span>}

      {citation.retrievedAt && (
        <small>Đọc nguồn lúc {new Date(citation.retrievedAt).toLocaleString('vi-VN')}</small>
      )}
      {citation.memoryId && <small>Đã tái xác minh từ bộ nhớ được chấp nhận</small>}
      {citation.reportStatus === 'draft' && (
        <small>Trích từ báo cáo nháp (chưa xác minh hoàn toàn)</small>
      )}
    </div>
  );
}
