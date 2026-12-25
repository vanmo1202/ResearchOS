/**
 * Handler cho endpoint `GET /api/analytics?range=7|30|90|all`:
 * tổng hợp thống kê hoạt động nghiên cứu, tài liệu PDF và chất lượng trích dẫn
 * theo múi giờ Việt Nam (`Asia/Ho_Chi_Minh`) trong một transaction chỉ đọc.
 */

const db = require("../config/database");

const ANALYTICS_TIMEZONE = "Asia/Ho_Chi_Minh";
const ALLOWED_RANGES = ["7", "30", "90", "all"];

module.exports = async (req, res, next) => {
  if (!req.owner) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const range = req.query.range || "30";
  if (!ALLOWED_RANGES.includes(range)) {
    return res.status(400).json({ success: false, error: "Invalid analytics range" });
  }

  try {
    const data = await db.transaction(
      async (tx) => {
        // Tính mốc bắt đầu theo ngày (00:00 giờ Việt Nam) nếu không chọn "all"
        const bounds = await tx.get(
          `SELECT
             CASE
               WHEN $1::int IS NULL THEN NULL
               ELSE (date_trunc('day', now() AT TIME ZONE $2) - ($1::int - 1) * interval '1 day') AT TIME ZONE $2
             END AS start`,
          [range === "all" ? null : Number(range), ANALYTICS_TIMEZONE],
        );

        const params = [req.owner, bounds.start];
        const scopedRequestsSql =
          "SELECT * FROM requests WHERE owner_id = $1 AND ($2::timestamptz IS NULL OR created_at >= $2)";

        // 1. Chỉ số tổng hợp: tổng nghiên cứu, nghiên cứu hoàn thành, tài liệu PDF
        const summary = await tx.get(
          `SELECT
             (SELECT count(*) FROM (${scopedRequestsSql}) r) AS research,
             (
               SELECT count(DISTINCT rr.request_id)
               FROM research_runs rr
               JOIN requests r ON r.id = rr.request_id
               WHERE r.owner_id = $1
                 AND rr.status = 'completed'
                 AND ($2::timestamptz IS NULL OR rr.completed_at >= $2)
             ) AS completed,
             (
               SELECT count(*)
               FROM documents
               WHERE owner_id = $1
                 AND deleted_at IS NULL
                 AND ($2::timestamptz IS NULL OR created_at >= $2)
             ) AS documents`,
          params,
        );

        // 2. Biểu đồ số nghiên cứu tạo theo từng ngày
        const timeline = await tx.all(
          `SELECT
             to_char(created_at AT TIME ZONE '${ANALYTICS_TIMEZONE}', 'YYYY-MM-DD') AS label,
             count(*) AS value
           FROM (${scopedRequestsSql}) r
           GROUP BY 1
           ORDER BY 1`,
          params,
        );

        // 3. Phân bố trạng thái lượt chạy mới nhất của các nghiên cứu
        const statuses = await tx.all(
          `SELECT
             coalesce(
               (SELECT status FROM research_runs WHERE request_id = r.id ORDER BY created_at DESC, id DESC LIMIT 1),
               'no_run'
             ) AS label,
             count(*) AS value
           FROM (${scopedRequestsSql}) r
           GROUP BY 1`,
          params,
        );

        // 4. Khối lượng nguồn và bằng chứng của 12 nghiên cứu gần nhất
        const volume = await tx.all(
          `SELECT
             r.id,
             r.topic AS label,
             (
               SELECT count(*)
               FROM source_versions s
               JOIN research_runs rr ON rr.id = s.run_id
               WHERE rr.request_id = r.id
             ) AS sources,
             coalesce(
               (
                 SELECT sum(jsonb_array_length(a.evidence_json))
                 FROM research_runs rr
                 JOIN LATERAL (
                   SELECT evidence_json
                   FROM analysis_versions
                   WHERE run_id = rr.id
                   ORDER BY created_at DESC, id DESC
                   LIMIT 1
                 ) a ON true
                 WHERE rr.request_id = r.id
               ),
               0
             ) AS evidence
           FROM (${scopedRequestsSql}) r
           ORDER BY r.created_at DESC, r.id
           LIMIT 12`,
          params,
        );

        // 5. Phân bố trạng thái xử lý PDF
        const pdf = await tx.all(
          `SELECT status AS label, count(*) AS value
           FROM documents
           WHERE owner_id = $1
             AND deleted_at IS NULL
             AND ($2::timestamptz IS NULL OR created_at >= $2)
           GROUP BY status`,
          params,
        );

        // 6. Phân bố trạng thái xác minh trích dẫn trong các báo cáo mới nhất
        const citations = await tx.all(
          `SELECT c.item->>'status' AS label, count(*) AS value
           FROM (${scopedRequestsSql}) r
           JOIN research_runs rr ON rr.request_id = r.id
           JOIN LATERAL (
             SELECT citation_validation_json
             FROM report_versions
             WHERE run_id = rr.id
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           ) report ON true
           CROSS JOIN LATERAL jsonb_array_elements(
             coalesce(report.citation_validation_json->'citations', '[]'::jsonb)
           ) c(item)
           WHERE c.item->>'status' IN ('verified', 'unsupported', 'unverified', 'inaccessible')
           GROUP BY 1`,
          params,
        );

        // 7. Đếm số nguồn Tavily thực sự có ít nhất một trích dẫn đã xác minh kèm bằng chứng
        const validSources = await tx.get(
          `SELECT count(DISTINCT c.item->>'sourceVersionId') AS value
           FROM (${scopedRequestsSql}) r
           JOIN research_runs rr ON rr.request_id = r.id
           JOIN LATERAL (
             SELECT citation_validation_json
             FROM report_versions
             WHERE run_id = rr.id
             ORDER BY created_at DESC, id DESC
             LIMIT 1
           ) report ON true
           CROSS JOIN LATERAL jsonb_array_elements(
             coalesce(report.citation_validation_json->'citations', '[]'::jsonb)
           ) c(item)
           JOIN source_versions s
             ON s.id = c.item->>'sourceVersionId'
            AND s.run_id = rr.id
           WHERE c.item->>'status' = 'verified'
             AND jsonb_array_length(coalesce(c.item->'evidenceIds', '[]'::jsonb)) > 0
             AND s.provider = 'tavily'`,
          params,
        );

        return {
          summary: { ...summary, validSources: citations.length > 0 ? validSources.value : null },
          timeline,
          statuses,
          volume,
          pdf,
          citations,
        };
      },
      { readOnly: true },
    );

    res.json({ success: true, data: { ...data, timezone: ANALYTICS_TIMEZONE, range } });
  } catch (error) {
    next(error);
  }
};
