const cookies=new Map();
const nativeFetch=global.fetch;
async function sessionFetch(url,options={}){const base=new URL(url).origin;return nativeFetch(url,{...options,headers:{Origin:'http://localhost:5173',Cookie:cookies.get(base)||'',...options.headers}});}
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

// Khởi động process thật trên port ngẫu nhiên, dùng database tạm riêng.
async function boot(mock = 'true') {
    const child = spawn(process.execPath, ['-e', `
        const { start } = require('./src/server');
        start().then(server => console.log('TEST_PORT=' + server.address().port));
    `], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT: '0', MOCK_LLM: mock, MOCK_SEARCH: 'true',
            LLM_PROVIDER: 'gemini', GEMINI_API_KEY: '', HTTP_RETRY_COUNT: '0' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error('Server startup timed out')); }, 10000);
        child.stdout.on('data', chunk => {
            output += chunk;
            const match = output.match(/TEST_PORT=(\d+)/);
            if (match) { clearTimeout(timer); resolve(match[1]); }
        });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited: ${code}; ${errors}`)); });
    });
    const base=`http://127.0.0.1:${port}`;
    const credentials={email:'workflow@example.test',password:'workflow-password-123',name:'Workflow'};
    let response=await nativeFetch(base+'/api/auth/login',{method:'POST',headers:{Origin:'http://localhost:5173','Content-Type':'application/json'},body:JSON.stringify(credentials)});
    if(response.status!==200) response=await nativeFetch(base+'/api/auth/register',{method:'POST',headers:{Origin:'http://localhost:5173','Content-Type':'application/json'},body:JSON.stringify(credentials)});
    cookies.set(base,response.headers.get('set-cookie').split(';')[0]);
    return {
        base: `http://127.0.0.1:${port}`,
        async stop() {
            if (child.exitCode !== null || child.signalCode !== null) return;
            await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
        }
    };
}

const input = { topic: 'Ứng dụng AI trong quản lý tồn kho siêu thị',
    goal: 'Tìm hiểu ứng dụng, dữ liệu cần có, lợi ích và hạn chế',
    scope: 'Tài liệu web công khai', outputLength: 'medium' };
async function post(base, body) {
    return sessionFetch(`${base}/api/research`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
}

test('Workflow 1: HTTP API, validation, PostgreSQL persistence and failed planner', async () => {
    let server;
    try {
        server = await boot();
        const health = await sessionFetch(`${server.base}/health`);
        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { status: 'ok', message: 'AI Research Agent Backend is running' });
        const response = await post(server.base, input);
        assert.equal(response.status, 201);
        const { data } = await response.json();
        assert.match(data.requestId, /^[0-9a-f-]{36}$/);
        assert.equal(data.status, 'planned');
        assert.equal(data.researchQuestions.length, 4);
        for (const q of data.researchQuestions) assert.ok(data.searchQueries.some(query => query.questionId === q.id));
        const readPlan = async () => {
            const response = await sessionFetch(`${server.base}/api/research/${data.requestId}`);
            assert.equal(response.status, 200);
            const saved = (await response.json()).data;
            assert.equal(saved.request.topic, input.topic);
            assert.equal(saved.request.goal, input.goal);
            assert.equal(saved.request.status, 'planned');
            assert.deepEqual(saved.researchQuestions, data.researchQuestions);
            assert.deepEqual(saved.searchQueries, data.searchQueries);
        };
        await readPlan();
        for (const invalid of [{ goal: 'Test' }, { ...input, outputLength: 'abc' },
            { ...input, topic: ' ' }, { ...input, goal: 1 }, { ...input, scope: null }, [], null]) {
            const response = await post(server.base, invalid);
            assert.equal(response.status, 400);
            assert.equal((await response.json()).success, false);
        }
        const missing = await sessionFetch(`${server.base}/api/research/missing`);
        assert.equal(missing.status, 404);
        assert.deepEqual(await missing.json(), { success: false, error: 'Resource not found' });
        const malformed = await sessionFetch(`${server.base}/api/research`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{'
        });
        assert.equal(malformed.status, 400);
        for (const length of ['short', 'long']) {
            const response = await post(server.base, { ...input, outputLength: length });
            assert.equal(response.status, 201);
            assert.equal((await response.json()).data.researchQuestions.length, length === 'short' ? 3 : 5);
        }
        await server.stop();
        server = await boot();
        await readPlan(); // Process mới vẫn đọc đúng plan đã lưu.
        await server.stop();
        // Startup validates required credentials before accepting HTTP requests.
        await assert.rejects(boot('false'), /Server exited: 1/);

    } finally {
        if (server) await server.stop();
    }
});

test('Planner: mock never calls fetch; real branch and malformed LLM output', async () => {
    const llm = require('../src/services/llm.service');
    const originalFetch = global.fetch;
    const originalEnv = { ...process.env };
    try {
        process.env.MOCK_LLM = 'true';
        delete process.env.GEMINI_API_KEY;
        global.fetch = async () => { throw new Error('Mock must never call network'); };
        const plan = await llm.generateResearchPlan(input);
        assert.equal(plan.researchQuestions.length, 4);
        process.env.MOCK_LLM = 'false';
        process.env.LLM_PROVIDER = 'gemini';
        process.env.GEMINI_API_KEY = 'test-placeholder';
        process.env.GEMINI_MODEL = 'test-model';
        global.fetch = async (url, options) => {
            assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
            const body = JSON.parse(options.body);
            assert.equal(body.model, 'test-model');
            assert.equal(body.response_format.type, 'json_object');
            return { ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
                researchQuestions: plan.researchQuestions.map(item => item.question),
                searchQueries: plan.searchQueries.map(item => item.query)
            }) } }] }) };
        };
        assert.deepEqual(await llm.generateResearchPlan(input), plan);
        global.fetch = async () => ({ ok: false, status: 429 });
        await assert.rejects(llm.generateResearchPlan(input), /Gemini API quota or rate limit exceeded/);
        assert.throws(() => llm.validatePlan({ ...plan, searchQueries: [] }), /invalid/);
        assert.throws(() => llm.validatePlan({ ...plan,
            searchQueries: [{ questionId: 'Q99', query: 'test' }] }), /invalid/);
    } finally {
        global.fetch = originalFetch;
        process.env = originalEnv;
    }
});
