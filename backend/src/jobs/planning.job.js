// Từ snapshot yêu cầu, trả kế hoạch để runner lưu cho các stage tiếp theo.
module.exports = async (ctx) => ({ plan: await ctx.provider.plan(ctx) });
