import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  COURSE_AUDIT_FILENAME,
  CookieJar,
  MANIFEST_FILENAME,
  MoodleClient,
  REQUEST_HISTORY_FILENAME,
  addRequestHistoryDelta,
  buildLinkExport,
  buildNamingPreview,
  buildObsidianIndexes,
  cleanHumanErrorNoise,
  detectAccessWarning,
  ensureUniqueRelativePath,
  extractEmbeddedAssets,
  formatLayeredFileName,
  htmlToMarkdown,
  inferExtensionFromContentType,
  isPathInside,
  isSafeRelativePath,
  isUnexpectedHtmlResponse,
  loadCourseAudit,
  loadManifest,
  loadRequestHistory,
  loadSiteProbeCache,
  normalizeMoodleHtmlForHash,
  parseAjaxCourseState,
  parseAssignmentHtml,
  parseCourseDom,
  parseEnvContent,
  readEnvConfig,
  safeHttpUrl,
  sanitizeSegment,
  saveSiteProbeCache,
  startGuiServer,
  syncCourses,
  toFsPath,
  type CourseScanResult,
} from '../src/index.js';

/** Raw loopback request so tests can set Host / Origin / Sec-Fetch-Site freely (fetch forbids Host). */
function rawRequest(
  baseUrl: string,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  const target = new URL(options.path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('paths: sanitizes Windows-invalid chars, reserved names, HTML tags, and trailing dots', () => {
  assert.equal(sanitizeSegment('<span>Week 1: Intro?</span>...'), 'Week 1_ Intro_');
  assert.equal(sanitizeSegment('CON'), '_CON');
  assert.equal(sanitizeSegment('nul.txt', { isFile: true }), '_nul.txt');
  assert.equal(sanitizeSegment('   ..  ', { fallback: 'empty' }), 'empty');
  assert.equal(sanitizeSegment('a'.repeat(150) + '.pdf', { isFile: true, maxLength: 40 }).endsWith('.pdf'), true);
});

test('paths: deduplicates colliding paths case-insensitively and guards traversal', () => {
  const used = new Set<string>();
  assert.equal(ensureUniqueRelativePath('Course/Notes.pdf', used), 'Course/Notes.pdf');
  assert.equal(ensureUniqueRelativePath('course/notes.pdf', used), 'course/notes (2).pdf');
  assert.equal(isPathInside('/tmp/root', '/tmp/root/sub/file.txt'), true);
  assert.equal(isPathInside('/tmp/root', '/tmp/root-evil/file.txt'), false);
});

test('html: converts Moodle HTML to Markdown, stabilizes hashes, and blocks unsafe link targets', () => {
  const md = htmlToMarkdown('<p>Hello <a href="/mod/page/view.php?id=5">Page</a></p>', 'https://lms.example.edu', 'Intro');
  assert.match(md, /^# Intro/);
  assert.match(md, /\[Page\]\(https:\/\/lms\.example\.edu\/mod\/page\/view\.php\?id=5\)/);

  const h1 = normalizeMoodleHtmlForHash('<a href="x?sesskey=AAA">Hi</a><img src="/theme/image.php/boost/core/111/f">');
  const h2 = normalizeMoodleHtmlForHash('<a href="x?sesskey=BBB">Hi</a><img src="/theme/image.php/boost/core/999/f">');
  assert.equal(h1, h2);

  assert.equal(safeHttpUrl('https://example.org/doc', 'https://lms.example.edu'), 'https://example.org/doc');
  assert.equal(safeHttpUrl('javascript:alert(1)', 'https://lms.example.edu'), null);
  assert.equal(safeHttpUrl('file:///C:/Windows/System32', 'https://lms.example.edu'), null);

  const urlFile = buildLinkExport('Docs', 'https://example.org/doc', 'url');
  assert.equal(urlFile.ext, 'url');
  assert.match(urlFile.content, /\[InternetShortcut\]/);
});

test('cookies: parses Netscape Cookies.txt, raw Cookie header, and Set-Cookie headers', () => {
  const netscape = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_lms.example.edu\tFALSE\t/\tTRUE\t4102444800\tMoodleSession\tabc123',
    '.example.edu\tTRUE\t/\tTRUE\t1\tExpiredCookie\told',
  ].join('\n');
  const jar = CookieJar.fromNetscapeText(netscape);
  assert.equal(jar.getCookieHeader('https://lms.example.edu/my/'), 'MoodleSession=abc123');

  const jar2 = CookieJar.fromHeaderString('MoodleSession=xyz; Theme=dark', 'https://lms.example.edu');
  assert.equal(jar2.getCookieHeader('https://lms.example.edu/course/view.php?id=1'), 'MoodleSession=xyz; Theme=dark');

  jar2.ingestSetCookie('NewCookie=42; Path=/course; Secure', 'https://lms.example.edu/course/view.php?id=1');
  assert.match(jar2.getCookieHeader('https://lms.example.edu/course/view.php?id=1'), /NewCookie=42/);
  assert.doesNotMatch(jar2.getCookieHeader('https://lms.example.edu/my/'), /NewCookie=42/);
});

test('scanner: parseAjaxCourseState nests mod_subsection recursively and skips invisible items', () => {
  const parsed = parseAjaxCourseState(
    {
      section: [
        { id: 1, number: 1, title: '<span>Week 1</span>', uservisible: true },
        { id: 2, number: 2, title: 'Lectures', component: 'mod_subsection', parentsectionid: 1, uservisible: true },
        { id: 3, number: 3, title: 'Hidden', uservisible: false },
      ],
      cm: [
        {
          id: 10,
          name: 'Slides.pdf',
          module: 'resource',
          url: 'https://lms.example.edu/mod/resource/view.php?id=10',
          sectionid: 2,
          uservisible: true,
        },
        {
          id: 11,
          name: 'Secret',
          module: 'resource',
          url: 'https://lms.example.edu/mod/resource/view.php?id=11',
          sectionid: 3,
          uservisible: false,
        },
      ],
    },
    'https://lms.example.edu',
  );

  assert.equal(parsed.sections.length, 2);
  assert.deepEqual(parsed.sections[1]?.pathParts, ['01 Week 1', '01 Lectures']);
  assert.equal(parsed.modules.length, 1);
  assert.deepEqual(parsed.modules[0]?.sectionPath, ['01 Week 1', '01 Lectures']);
});

test('scanner: parseCourseDom captures section summaries, labels, and modules', () => {
  const html = `
    <html><body>
      <header id="page-header"><h1>Intro to CS</h1></header>
      <ul>
        <li id="section-1" class="section" data-sectionid="101" data-section="1">
          <div class="course-section-header"><h3 class="sectionname">Week 1</h3></div>
          <div class="content">
            <div class="summary"><p>Welcome to Week 1!</p></div>
            <ul class="section">
              <li class="activity modtype_label" data-id="201">
                <div class="description-inner"><p>Remember to read chapter 1.</p></div>
              </li>
              <li class="activity modtype_resource" data-id="202">
                <a class="aalink" href="/mod/resource/view.php?id=202">
                  <span class="instancename">Syllabus <span class="accesshide">File</span></span>
                </a>
              </li>
            </ul>
          </div>
        </li>
      </ul>
    </body></html>
  `;
  const dom = parseCourseDom(html, 'https://lms.example.edu');
  assert.equal(dom.courseTitle, 'Intro to CS');
  assert.equal(dom.sections.length, 1);
  assert.match(dom.sectionSummaries.get('101') ?? '', /Welcome to Week 1/);
  assert.equal(dom.labels.length, 1);
  assert.equal(dom.modules.length, 1);
  assert.equal(dom.modules[0]?.name, 'Syllabus');
});

test('downloader: dry-run leaves disk untouched and second sync skips unchanged items', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-archiver-test-'));
  try {
    const client = new MoodleClient({ baseUrl: 'https://lms.example.edu' });
    const scan: CourseScanResult = {
      course: { id: 7, fullname: 'Test Course', viewUrl: 'https://lms.example.edu/course/view.php?id=7' },
      source: 'ajax',
      sections: [
        { id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '<p>Hi</p>' },
      ],
      items: [
        {
          key: 'course:7:summary:1',
          courseId: 7,
          courseName: 'Test Course',
          sectionPath: ['01 Week 1'],
          moduleType: 'section_summary',
          kind: 'markdown',
          title: 'Week 1 Summary',
          relativePath: '01 Week 1/_Section Summary.md',
          content: '# Week 1\n\nHi\n',
          contentHash: 'abc123',
          sizeBytes: 13,
        },
      ],
      warnings: [],
      scannedAt: new Date().toISOString(),
    };

    const dry = await syncCourses(client, [scan], { outDir: tmpDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.courses[0]?.totalItems, 1);
    assert.equal(dry.courses[0]?.newItems, 1);
    assert.deepEqual(await fs.readdir(tmpDir), []);

    const first = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(first.downloaded, 1);
    assert.equal(first.skipped, 0);
    assert.equal(first.failed, 0);

    const second = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(second.downloaded, 0);
    assert.equal(second.skipped, 1);

    // Verify per-course _audit.json exists and allows incremental skipping even without root manifest.
    const audit = await loadCourseAudit(tmpDir, 'Test Course');
    assert.ok(audit, `${COURSE_AUDIT_FILENAME} should exist inside course folder`);
    assert.equal(audit.counts.skipped, 1);
    await fs.rm(path.join(tmpDir, MANIFEST_FILENAME), { force: true });

    const third = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(third.downloaded, 0);
    assert.equal(third.skipped, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server: serves GUI HTML and JSON API endpoints on loopback', async () => {
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu' });
  try {
    const htmlRes = await fetch(srv.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Moodle Archiver/);

    const statusRes = await fetch(`${srv.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { baseUrl: string; authenticated: boolean };
    assert.equal(status.baseUrl, 'https://moodle.example.edu');
    assert.equal(status.authenticated, false);

    const archiveRes = await fetch(`${srv.url}/api/archive`);
    assert.equal(archiveRes.status, 200);

    const logsRes = await fetch(`${srv.url}/api/logs`);
    assert.equal(logsRes.status, 200);
    const logsData = (await logsRes.json()) as { logs: Array<{ message: string }> };
    assert.equal(logsData.logs.length > 0, true);
  } finally {
    await srv.close();
  }
});

test('env: parses quoted values/comments and reads typed config without leaking secrets', () => {
  const parsed = parseEnvContent(`
    # Private config
    MOODLE_URL="https://moodle.example.edu"
    MOODLE_COURSES=12, 34
    MOODLE_CONCURRENCY=8
    MOODLE_LINK_FORMAT=html
    MOODLE_HTML_SNAPSHOTS=true
    MOODLE_PORT=4500
  `);
  const cfg = readEnvConfig(parsed);
  assert.equal(cfg.url, 'https://moodle.example.edu');
  assert.deepEqual(cfg.courseIds, [12, 34]);
  assert.equal(cfg.concurrency, 8);
  assert.equal(cfg.linkFormat, 'html');
  assert.equal(cfg.includeHtmlSnapshots, true);
  assert.equal(cfg.port, 4500);
});

test('naming: layers fileNameSource, indexing, course prefix, and custom template', () => {
  const base = {
    courseName: 'Intro to AI',
    courseShortName: 'AI101',
    sectionTitle: 'Week 1',
    subsectionTitle: 'Lectures',
    orderIndex: 2,
    siteTitle: 'Lecture 2 Slides',
    originalFilename: 'ai101_w02_v3.pdf',
    ext: '.pdf',
  };

  assert.equal(
    formatLayeredFileName(base, {
      fileNameSource: 'original',
      indexFiles: true,
      indexPadWidth: 3,
      prefixWithCourse: true,
      courseLabelMode: 'shortname',
      separator: ' - ',
    }),
    'AI101 - 002 ai101_w02_v3.pdf',
  );

  assert.equal(
    formatLayeredFileName(base, {
      fileNameSource: 'site',
      indexFiles: true,
      indexPadWidth: 2,
      customTemplate: '{course}_{section}_{index}_{title}',
      courseLabelMode: 'custom',
      customCourseLabel: 'CS26',
    }),
    'CS26_Week 1_02_Lecture 2 Slides.pdf',
  );

  const preview = buildNamingPreview({ indexFolders: false, prefixWithCourse: true, courseLabelMode: 'shortname' });
  assert.equal(preview.length, 3);
  assert.match(preview[0]!.path, /^AI101\/Week 1\/Lectures\/AI101 - Lecture 1 Slides\.pdf$/);

  // Human copy-paste noise cleaning preserves real identifiers ("Lecture 1", "2026")
  assert.equal(cleanHumanErrorNoise('Copy of Lecture 1 Notes (2) - copy__FINAL_final'), 'Lecture 1 Notes FINAL');
  assert.equal(cleanHumanErrorNoise('Copy (2) of lec1_notes (1)_copy'), 'lec1_notes');
  assert.equal(cleanHumanErrorNoise('Week 3 Lab 2026 [1]'), 'Week 3 Lab 2026');
  assert.equal(
    formatLayeredFileName(
      {
        courseName: 'Intro to AI',
        siteTitle: 'Copy of Lecture 1 (2)',
        ext: '.pdf',
      },
      { cleanHumanNoise: true },
    ),
    'Lecture 1.pdf',
  );
});

test('server: /api/naming/preview updates layered settings and returns sample paths', async () => {
  const srv = await startGuiServer({ port: 0 });
  try {
    const res = await fetch(`${srv.url}/api/naming/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        naming: { fileNameSource: 'original', indexFiles: true, prefixWithCourse: true, courseLabelMode: 'shortname' },
        filters: { forum: false },
      }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      naming: { fileNameSource: string };
      filters: { forum: boolean };
      preview: Array<{ path: string }>;
    };
    assert.equal(data.naming.fileNameSource, 'original');
    assert.equal(data.filters.forum, false);
    assert.match(data.preview[0]!.path, /AI101 - 01 AI101_w01_final_v2\.pdf/);
  } finally {
    await srv.close();
  }
});

test('safety guards: invisible unicode, double extensions, content-type sniffing, HTML guard, and embeds', () => {
  // Invisible / zero-width characters removed automatically.
  assert.equal(sanitizeSegment('Week\u200B 1\uFEFF Notes'), 'Week 1 Notes');

  // Double extension & space-before-dot cleanup.
  assert.equal(
    formatLayeredFileName({ courseName: 'C', siteTitle: 'slides.pdf.pdf' }),
    'slides.pdf',
  );
  assert.equal(
    formatLayeredFileName({ courseName: 'C', siteTitle: 'report .pdf' }),
    'report.pdf',
  );

  // Content-Type fallback extension inference.
  assert.equal(inferExtensionFromContentType('application/pdf; charset=binary'), '.pdf');
  assert.equal(
    inferExtensionFromContentType('application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    '.pptx',
  );

  // Login-page HTML guard for binary downloads.
  assert.equal(isUnexpectedHtmlResponse('text/html; charset=utf-8', 'https://lms.example.edu/login/index.php'), true);
  assert.equal(isUnexpectedHtmlResponse('text/html', 'https://lms.example.edu/mod/resource/view.php?id=1'), true);
  assert.equal(isUnexpectedHtmlResponse('application/pdf', 'https://lms.example.edu/pluginfile.php/1/a.pdf'), false);

  // Inline /pluginfile.php/ embeds, external video iframe, theme icon skip, and draftfile warning.
  const embeds = extractEmbeddedAssets(
    `
      <embed src="/pluginfile.php/10/mod_page/content/1/guide.pdf" />
      <iframe src="https://www.youtube.com/embed/abc" title="Lecture Video"></iframe>
      <img src="/theme/image.php/boost/core/123/icon.svg" />
      <a href="/draftfile.php/99/user/draft/1/oops.pdf">Broken</a>
    `,
    'https://lms.example.edu',
    'https://lms.example.edu',
    new Set(),
  );
  assert.equal(embeds.embeddedFiles.length, 1);
  assert.equal(embeds.embeddedFiles[0]?.filename, 'guide.pdf');
  assert.equal(embeds.externalLinks.length, 1);
  assert.equal(embeds.externalLinks[0]?.label, 'Lecture Video');
  assert.equal(embeds.hasDraftFileLinks, true);
});

test('assignment: separates instructions+deadlines from graded feedback and excludes student submissions', () => {
  const html = `
    <div id="region-main">
      <div class="activity-dates">
        <div><strong>Opened:</strong> Monday, 1 September 2026, 9:00 AM</div>
        <div><strong>Due:</strong> Friday, 15 September 2026, 11:59 PM</div>
      </div>
      <div id="intro"><p>Write a 1500-word essay on neural networks.</p></div>
      <a href="/pluginfile.php/10/mod_assign/introattachment/1/rubric.pdf">rubric.pdf</a>
      <a href="/pluginfile.php/10/assignsubmission_file/submission_files/2/my_essay.docx">my_essay.docx</a>
      <a href="/pluginfile.php/10/assignfeedback_file/feedback_files/3/annotated.pdf">annotated.pdf</a>
      <table class="submissionstatustable">
        <tr><th>Submission status</th><td>Submitted for grading</td></tr>
        <tr><th>Time remaining</th><td>Assignment was submitted 2 days early</td></tr>
        <tr><th>Last modified</th><td>Wednesday, 13 September 2026, 4:00 PM</td></tr>
      </table>
      <table class="feedbacktable">
        <tr><th>Grade</th><td>92.00 / 100.00</td></tr>
        <tr><th>Feedback comments</th><td><p>Strong analysis and clear citations.</p></td></tr>
      </table>
    </div>
  `;
  const parsed = parseAssignmentHtml(html, 'Essay 1', 'https://lms.example.edu', 'https://lms.example.edu');
  assert.equal(parsed.submitted, true);
  assert.equal(parsed.grade, '92.00 / 100.00');
  assert.match(parsed.instructionsMd, /## Deadlines/);
  assert.match(parsed.instructionsMd, /Friday, 15 September 2026/);
  assert.match(parsed.instructionsMd, /1500-word essay/);
  assert.doesNotMatch(parsed.instructionsMd, /92\.00/);

  assert.match(parsed.feedbackMd, /\*\*Submitted:\*\* Yes/);
  assert.match(parsed.feedbackMd, /92\.00 \/ 100\.00/);
  assert.match(parsed.feedbackMd, /Strong analysis/);
  assert.deepEqual(
    parsed.attachments.map((a) => a.subfolder),
    ['Brief', 'Feedback'],
  );
});

test('obsidian: builds standard GFM _Index.md hierarchy with summary, ruler, deadlines, and no wikilinks', () => {
  const scan: CourseScanResult = {
    course: { id: 1, fullname: 'AI Systems', viewUrl: 'https://lms.example.edu/course/view.php?id=1' },
    source: 'ajax',
    courseSummaryHtml: '<p>Welcome to AI Systems 2026.</p>',
    sections: [
      { id: '10', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '<p>Foundations</p>' },
      { id: '20', number: 2, title: 'Lectures', pathParts: ['01 Week 1', '01 Lectures'], parentId: '10', isSubsection: true, summaryHtml: '<p>Slides here</p>' },
    ],
    items: [
      {
        key: 'course:1:resource:1',
        courseId: 1,
        courseName: 'AI Systems',
        sectionPath: ['01 Week 1', '01 Lectures'],
        moduleType: 'resource',
        kind: 'file',
        title: 'Lecture 1',
        relativePath: '01 Week 1/01 Lectures/Lecture 1.pdf',
      },
      {
        key: 'course:1:assign-instructions:5',
        courseId: 1,
        courseName: 'AI Systems',
        sectionPath: ['01 Week 1'],
        moduleId: '5',
        moduleType: 'assign',
        kind: 'markdown',
        title: 'Essay 1 — Instructions',
        relativePath: '01 Week 1/Essay 1/_Assessment Instructions.md',
        assessmentMeta: {
          submitted: true,
          submissionStatus: 'Submitted for grading',
          grade: '90 / 100',
          deadlines: [{ label: 'Due', value: '15 Sep 2026' }],
        },
      },
      {
        key: 'course:1:assign-feedback:5',
        courseId: 1,
        courseName: 'AI Systems',
        sectionPath: ['01 Week 1'],
        moduleId: '5',
        moduleType: 'assign',
        kind: 'markdown',
        title: 'Essay 1 — Graded Feedback',
        relativePath: '01 Week 1/Essay 1/_Graded Feedback.md',
        assessmentMeta: {
          submitted: true,
          submissionStatus: 'Submitted for grading',
          grade: '90 / 100',
          deadlines: [{ label: 'Due', value: '15 Sep 2026' }],
        },
      },
    ],
    warnings: [],
    notedForms: [
      { sectionPath: ['01 Week 1'], title: 'Course Feedback Poll', moduleType: 'feedback' },
    ],
    scannedAt: new Date().toISOString(),
  };

  const indexes = buildObsidianIndexes([scan], 'https://lms.example.edu');
  const byPath = new Map(indexes.map((f) => [f.relPath, f.content]));

  const root = byPath.get('_Index.md') ?? '';
  assert.match(root, /## All Assessments, Submissions & Deadlines/);
  assert.match(root, /Essay 1/);
  assert.match(root, /15 Sep 2026/);
  assert.match(root, /90 \/ 100/);

  const courseIdx = byPath.get('AI Systems/_Index.md') ?? '';
  assert.match(courseIdx, /Welcome to AI Systems 2026\.\n\n---/);
  assert.match(courseIdx, /## Course Outline/);
  assert.match(courseIdx, /\[Week 1\]\(01%20Week%201\/_Index\.md\)/);
  assert.match(courseIdx, /\[Lecture 1\]\(01%20Week%201\/01%20Lectures\/Lecture%201\.pdf\)/);
  assert.match(courseIdx, /- Course Feedback Poll \*\(form\/poll module: `feedback`, not downloaded\)\*/);

  const secIdx = byPath.get('AI Systems/01 Week 1/_Index.md') ?? '';
  assert.match(secIdx, /- Course Feedback Poll \*\(form\/poll module: `feedback`, not downloaded\)\*/);

  const subIdx = byPath.get('AI Systems/01 Week 1/01 Lectures/_Index.md') ?? '';
  assert.match(subIdx, /Slides here\n\n---/);
  assert.match(subIdx, /\[Lecture 1\]\(Lecture%201\.pdf\)/);

  // Strictly standard Markdown links — zero wikilinks anywhere.
  for (const file of indexes) {
    assert.equal(file.content.includes('[['), false, `Found wikilink in ${file.relPath}`);
  }
});

test('client: detectAccessWarning catches rate-limits, WAF/CAPTCHA blocks, auth, and maintenance', () => {
  const rl = detectAccessWarning(429, new Headers({ 'Retry-After': '4' }), '', 'https://lms.example.edu/x');
  assert.equal(rl?.kind, 'rate-limit');
  assert.equal(rl?.retryAfterMs, 4000);

  const waf = detectAccessWarning(403, new Headers({ 'cf-mitigated': 'challenge' }), 'Just a moment...');
  assert.equal(waf?.kind, 'blocked');

  const auth = detectAccessWarning(401, new Headers(), '');
  assert.equal(auth?.kind, 'auth');

  const maint = detectAccessWarning(503, new Headers(), 'Site is currently undergoing maintenance');
  assert.equal(maint?.kind, 'maintenance');

  assert.equal(detectAccessWarning(200, new Headers(), 'Normal Moodle page'), null);
});

test('client: probe runs only once (cached) and request counter tracks GET/POST accurately', async () => {
  const hits: string[] = [];
  const mock = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (req.url === '/lib/ajax/service.php') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: false, data: { sitename: 'Mock U', typeoflogin: 1, enablewebservices: 0, enablemobilewebservice: 0 } }]));
      return;
    }
    if (req.url === '/UPGRADING.md') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('## 4.5.4\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const p1 = await client.probe();
    const p2 = await client.probe();
    assert.equal(p1.siteName, 'Mock U');
    assert.equal(p1.moodleVersion, '4.5.4');
    assert.equal(p2.moodleVersion, '4.5.4');
    // Second probe() returned cache — exactly 1 POST + 1 GET total.
    assert.equal(hits.length, 2);
    assert.deepEqual(client.stats, { get: 1, post: 1, total: 2 });

    // Persistent site probe cache stores public metadata only (no credentials).
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-probe-cache-'));
    try {
      await saveSiteProbeCache(tmpDir, p1);
      const reloaded = await loadSiteProbeCache(tmpDir, baseUrl);
      assert.equal(reloaded?.moodleVersion, '4.5.4');
      assert.equal(reloaded?.enableMobileWebService, false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  }
});

test('manifest: rolling 7-day request history accumulates and prunes expired buckets without secrets', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-req-history-'));
  try {
    const day1 = new Date('2026-12-01T12:00:00Z');
    const day5 = new Date('2026-12-05T12:00:00Z');
    const day10 = new Date('2026-12-10T12:00:00Z');

    await addRequestHistoryDelta(tmpDir, { get: 10, post: 2, total: 12 }, 7, day1);
    await addRequestHistoryDelta(tmpDir, { get: 5, post: 1, total: 6 }, 7, day5);
    const total = await addRequestHistoryDelta(tmpDir, { get: 4, post: 1, total: 5 }, 7, day10);

    // day1 (2026-12-01) is 9 days before day10 -> pruned; day5 + day10 kept.
    assert.deepEqual(total, { get: 9, post: 2, total: 11 });
    const loaded = await loadRequestHistory(tmpDir, 7, day10);
    assert.equal('2026-12-01' in loaded.file.buckets, false);
    assert.equal('2026-12-05' in loaded.file.buckets, true);
    assert.equal('2026-12-10' in loaded.file.buckets, true);

    const rawText = await fs.readFile(path.join(tmpDir, REQUEST_HISTORY_FILENAME), 'utf8');
    assert.doesNotMatch(rawText, /http|cookie|password|sesskey/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server guard: rejects foreign Host (DNS rebinding), cross-origin, cross-site, and non-JSON POSTs', async () => {
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu' });
  try {
    const port = new URL(srv.url).port;
    const jsonPost = (headers: Record<string, string>) =>
      rawRequest(srv.url, {
        method: 'POST',
        path: '/api/naming/preview',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: '{}',
      });

    // DNS rebinding: attacker hostname resolving to 127.0.0.1.
    const rebinding = await rawRequest(srv.url, { path: '/api/status', headers: { Host: `evil.example:${port}` } });
    assert.equal(rebinding.status, 403);
    assert.doesNotMatch(rebinding.body, /moodle\.example\.edu/);

    // Cross-origin browser page.
    assert.equal((await jsonPost({ Origin: 'https://evil.example' })).status, 403);
    assert.equal((await jsonPost({ Origin: 'null' })).status, 403);
    assert.equal((await jsonPost({ Origin: `https://127.0.0.1:${port}` })).status, 403);

    // Fetch metadata says cross-site.
    assert.equal((await jsonPost({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);

    // "Simple" CORS POST (text/plain, no preflight) must not reach a live endpoint.
    const simplePost = await rawRequest(srv.url, {
      method: 'POST',
      path: '/api/auth/env',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(simplePost.status, 415);
    const noTypePost = await rawRequest(srv.url, { method: 'POST', path: '/api/sync', body: '{}' });
    assert.equal(noTypePost.status, 415);

    // Legitimate same-origin GUI requests (127.0.0.1 and localhost) still work.
    assert.equal(
      (await jsonPost({ Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' })).status,
      200,
    );
    assert.equal(
      (await jsonPost({ Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).status,
      200,
    );
    assert.equal((await rawRequest(srv.url, { path: '/', headers: { 'Sec-Fetch-Site': 'none' } })).status, 200);
  } finally {
    await srv.close();
  }
});

test('paths/manifest: tampered manifest and _audit.json paths can never escape outDir', async () => {
  assert.equal(isSafeRelativePath('Course/01 Week 1/Notes.pdf'), true);
  for (const bad of ['../evil.txt', 'Course/../../evil.txt', '/etc/passwd', 'C:/Windows/evil.dll', 'C:evil', 'a\\..\\b', 'a//b', './a', '', 42]) {
    assert.equal(isSafeRelativePath(bad), false, `expected unsafe: ${String(bad)}`);
  }
  const root = path.join(os.tmpdir(), 'moodle-root');
  assert.throws(() => toFsPath(root, '../escape.txt'), /outside the output folder/);
  if (process.platform === 'win32') {
    // Backslashes are path separators only on Windows.
    assert.throws(() => toFsPath(root, 'sub/..\\..\\escape.txt'), /outside the output folder/);
  }
  assert.equal(toFsPath(root, 'sub/file.txt'), path.join(root, 'sub', 'file.txt'));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-tamper-'));
  try {
    const entry = (relativePath: string) => ({ key: relativePath, courseId: 1, relativePath, sizeBytes: 1, downloadedAt: '' });
    await fs.writeFile(
      path.join(tmpDir, MANIFEST_FILENAME),
      JSON.stringify({
        version: 1,
        baseUrl: 'https://lms.example.edu',
        entries: { ok: entry('Course/ok.pdf'), bad: entry('../../outside.pdf'), abs: entry('C:/outside.pdf') },
      }),
    );
    const manifest = await loadManifest(tmpDir, 'https://lms.example.edu');
    assert.deepEqual(Object.keys(manifest.entries), ['ok']);

    await fs.mkdir(path.join(tmpDir, 'Course'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'Course', COURSE_AUDIT_FILENAME),
      JSON.stringify({
        version: 1,
        items: {
          ok: { key: 'ok', localPath: 'Brief/brief.pdf', status: 'downloaded' },
          bad: { key: 'bad', localPath: '../../outside.pdf', status: 'downloaded' },
        },
      }),
    );
    const audit = await loadCourseAudit(tmpDir, 'Course');
    assert.deepEqual(Object.keys(audit?.items ?? {}), ['ok']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
