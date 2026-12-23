import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import {
  AUDITS_DIRNAME,
  COURSE_AUDIT_FILENAME,
  CookieJar,
  MANIFEST_FILENAME,
  MoodleClient,
  REQUEST_HISTORY_FILENAME,
  SETTINGS_FILENAME,
  addRequestHistoryDelta,
  applyMarkdownCleanup,
  buildCleanLabelTitle,
  buildLinkExport,
  buildNamingPreview,
  buildObsidianIndexes,
  cleanExistingArchive,
  cleanHeadingTitle,
  cleanHumanErrorNoise,
  cleanMarkdownBodyText,
  clampLogFiles,
  computeFormatSignature,
  createCleanZipFile,
  createRunLogger,
  deduplicateSectionLabels,
  deleteProfile,
  describeCleanupRisks,
  detectAccessWarning,
  detectCourseDownloadContent,
  detectFlatArchive,
  encodeMarkdownPath,
  ensureUniqueRelativePath,
  extractEmbeddedAssets,
  extractResourceDownloadUrl,
  extractWeekNumber,
  fixGluedAcademicPrefixes,
  formatCompactDate,
  formatFolderSegment,
  formatLayeredFileName,
  formatMoodleDateShort,
  formatZipFilename,
  getCourseAuditPath,
  getManifestPath,
  getRawHtmlDir,
  getRequestHistoryPath,
  getSafeDefaultSettings,
  getSettingsPath,
  htmlToMarkdown,
  indexFileName,
  inferExtensionFromContentType,
  isDirectHtmlFileResource,
  isExcludedFromZip,
  isPathInside,
  isPersonalProgressFile,
  isSafeRelativePath,
  isUnexpectedHtmlResponse,
  loadCourseAudit,
  loadManifest,
  loadProfilesRegistry,
  loadRequestHistory,
  loadSavedPreferences,
  loadSiteProbeCache,
  migrateFlatCoursesToSiteFolder,
  normalizeMoodleDate,
  normalizeMoodleHtmlForHash,
  parseAjaxCourseState,
  parseAssignmentHtml,
  parseCourseDom,
  parseEnvContent,
  parseMoodleCourseZip,
  parseZipBuffer,
  purgeArchivedCourses,
  readEnvConfig,
  readableLinkLabel,
  redactText,
  redactUrl,
  resolveCourseFolderName,
  safeHttpUrl,
  sanitizeMarkdownForSharing,
  sanitizeSegment,
  savePreferences,
  saveSiteProbeCache,
  scanCourse,
  shortenWeekLabel,
  startGuiServer,
  streamCleanZipArchive,
  stripLongPathPrefix,
  suggestShortCourseAlias,
  syncCourses,
  toFsPath,
  toLongFsPath,
  trimAtWordBoundary,
  upsertProfile,
  validateCustomTemplate,
  withMoodleSourceLink,
  writeObsidianIndexes,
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
  assert.equal(sanitizeSegment('02 Lecture Slide#1.pdf', { isFile: true }), '02 Lecture Slide 1.pdf');
  assert.equal(sanitizeSegment('Note^2'), 'Note 2');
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
          key: 'course:7:note:1',
          courseId: 7,
          courseName: 'Test Course',
          sectionPath: ['01 Week 1'],
          moduleType: 'label',
          kind: 'markdown',
          title: 'Week 1 Note',
          relativePath: '01 Week 1/Notes/Week 1 Note.md',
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
    assert.ok(audit, `${COURSE_AUDIT_FILENAME} should exist in .audits/`);
    assert.equal(audit.counts.skipped, 1);
    await fs.rm(getManifestPath(tmpDir), { force: true });

    const third = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(third.downloaded, 0);
    assert.equal(third.skipped, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server: serves GUI HTML and JSON API endpoints on loopback', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-srv-test-'));
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu', outDir: tmpDir });
  try {
    const htmlRes = await fetch(srv.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /The Swartz System/);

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
    await fs.rm(tmpDir, { recursive: true, force: true });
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
  assert.equal(preview.length, 4);
  assert.match(preview[0]!.path, /^AI101\/Week 1\/Lectures\/AI101 - Lecture 1 Slides\.pdf$/);

  // Human copy-paste noise cleaning preserves real identifiers ("Lecture 1", "2026")
  // and protects underscores on code/data files while cleaning underscores on documents & folders.
  assert.equal(cleanHumanErrorNoise('Copy of Lecture 1 Notes (2) - copy__FINAL_final'), 'Lecture 1 Notes FINAL');
  assert.equal(cleanHumanErrorNoise('Copy (2) of lec1_notes (1)_copy', { ext: '.ipynb' }), 'lec1_notes');
  assert.equal(cleanHumanErrorNoise('Copy (2) of lec1_notes (1)_copy', { ext: '.pdf' }), 'lec1 notes');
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-preview-test-'));
  const srv = await startGuiServer({ port: 0, outDir: tmpDir });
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
    await fs.rm(tmpDir, { recursive: true, force: true });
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

test('obsidian: builds named "<Folder> Index.md" GFM hierarchy with summary, ruler, deadlines, and no wikilinks', () => {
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
        relativePath: '01 Week 1/Essay 1/Assessment Instructions.md',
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
        relativePath: '01 Week 1/Essay 1/Graded Feedback.md',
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

  const root = byPath.get('Moodle Archive Index.md') ?? '';
  assert.match(root, /## Assessments & Deadlines/);
  assert.match(root, /Essay 1/);
  assert.match(root, /15 Sep 2026/);
  assert.match(root, /90 \/ 100/);
  assert.match(root, /\[AI Systems\]\(AI%20Systems\/AI%20Systems%20Index\.md\)/);
  assert.match(root, /\[Open on Moodle\]\(https:\/\/lms\.example\.edu\/course\/view\.php\?id=1\)/);

  const courseIdx = byPath.get('AI Systems/AI Systems Index.md') ?? '';
  assert.match(courseIdx, /Welcome to AI Systems 2026\.\n\n---/);
  assert.match(courseIdx, /## Sections/);
  assert.match(courseIdx, /\[Open Course on Moodle\]\(https:\/\/lms\.example\.edu\/course\/view\.php\?id=1\)/);
  assert.match(courseIdx, /\[Week 1\]\(01%20Week%201\/01%20Week%201%20Index\.md\)/);
  assert.match(courseIdx, /\[Lectures\]\(01%20Week%201\/01%20Lectures\/01%20Lectures%20Index\.md\)/);
  assert.equal(courseIdx.includes('<details>'), false, 'Course index should not contain raw HTML <details> blocks');

  const secIdx = byPath.get('AI Systems/01 Week 1/01 Week 1 Index.md') ?? '';
  assert.match(secIdx, /\[Open Section on Moodle\]\(https:\/\/lms\.example\.edu\/course\/view\.php\?id=1#section-1\)/);
  assert.match(secIdx, /\[Lectures\]\(01%20Lectures\/01%20Lectures%20Index\.md\)/);
  assert.match(secIdx, /### Not Downloaded/);
  assert.match(secIdx, /- Course Feedback Poll \*\(form\/poll module: `feedback`, not downloaded\)\*/);

  const subIdx = byPath.get('AI Systems/01 Week 1/01 Lectures/01 Lectures Index.md') ?? '';
  assert.match(subIdx, /\[Open Subsection on Moodle\]/);
  assert.match(subIdx, /Slides here\n\n---/);
  assert.match(subIdx, /### Files & Slides/);
  assert.match(subIdx, /\[Lecture 1\]\(Lecture%201\.pdf\)/);

  // No legacy fixed-name indexes are generated any more.
  assert.equal(indexes.some((f) => f.relPath.endsWith('_Index.md')), false);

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

    const rawText = await fs.readFile(getRequestHistoryPath(tmpDir), 'utf8');
    assert.doesNotMatch(rawText, /http|cookie|password|sesskey/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server guard: rejects foreign Host (DNS rebinding), cross-origin, cross-site, and non-JSON POSTs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-guard-test-'));
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu', outDir: tmpDir });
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
    await fs.rm(tmpDir, { recursive: true, force: true });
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

test('logger: rotates run logs (min 1, default 4), redacts secrets, and saves debug snapshots', async () => {
  assert.equal(clampLogFiles(0), 1);
  assert.equal(clampLogFiles(-5), 1);
  assert.equal(clampLogFiles(undefined), 4);
  assert.equal(clampLogFiles(''), 4);
  assert.equal(clampLogFiles(7), 7);

  assert.equal(
    redactUrl('https://lms.example.edu/lib/ajax/service.php?sesskey=abc123&info=core_courseformat_get_state&token=xyz'),
    'https://lms.example.edu/lib/ajax/service.php?sesskey=REDACTED&info=core_courseformat_get_state&token=REDACTED',
  );
  assert.doesNotMatch(
    redactText('{"sesskey":"secret99"} MoodleSession=deadbeef; name="logintoken" value="tok42"'),
    /secret99|deadbeef|tok42/,
  );

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-logger-test-'));
  try {
    // Create 6 runs with default maxFiles=4; only the newest 4 should remain.
    const paths: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const log = createRunLogger({ dir: tmpDir, label: `run-${i}`, level: i === 5 ? 'debug' : 'info' });
      assert.ok(log.filePath);
      paths.push(log.filePath);
      log.info('http', 'request', {
        url: 'https://lms.example.edu/lib/ajax/service.php?sesskey=supersecret',
        password: 'pw-should-not-appear',
        cookiesSent: true,
      });
      if (i === 5) {
        const snap = log.snapshot('course-1.html', '<html>{"sesskey":"htmlsecret"}</html>');
        assert.ok(snap);
        const snapText = await fs.readFile(snap, 'utf8');
        assert.doesNotMatch(snapText, /htmlsecret/);
      }
      log.close();
      await new Promise((r) => setTimeout(r, 10));
    }
    const remainingLogs = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.log'));
    assert.equal(remainingLogs.length, 4);

    const lastLogText = await fs.readFile(paths[5]!, 'utf8');
    assert.doesNotMatch(lastLogText, /supersecret|pw-should-not-appear/);
    assert.match(lastLogText, /"cookiesSent":true/);
    assert.match(lastLogText, /"event":"snapshot\.saved"/);

    // Setting maxFiles=1 rotates down to a single log file.
    const single = createRunLogger({ dir: tmpDir, maxFiles: 1, label: 'only-one' });
    single.close();
    const afterMin = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.log'));
    assert.equal(afterMin.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader: unwraps embedded mod_resource HTML wrapper pages and downloads binary PDF', async () => {
  const origin = 'https://lms.example.edu';
  const embedHtml = `
    <div id="region-main">
      <div class="resourcecontent">
        <object id="resourceobject" data="/pluginfile.php/42/mod_resource/content/1/brief.pdf" type="application/pdf"></object>
      </div>
    </div>`;
  assert.equal(
    extractResourceDownloadUrl(embedHtml, `${origin}/mod/resource/view.php?id=1274`, origin),
    `${origin}/pluginfile.php/42/mod_resource/content/1/brief.pdf`,
  );
  const workaroundHtml = `
    <div id="region-main">
      <div class="resourceworkaround">
        Click <a href="https://lms.example.edu/pluginfile.php/99/mod_resource/content/2/slides.pdf">slides.pdf</a>
      </div>
    </div>`;
  assert.equal(
    extractResourceDownloadUrl(workaroundHtml, `${origin}/mod/resource/view.php?id=1271`, origin),
    `${origin}/pluginfile.php/99/mod_resource/content/2/slides.pdf`,
  );
  // Cross-origin links must never be followed/unwrapped.
  const crossOriginHtml = `<iframe src="https://evil.example/pluginfile.php/1/a.pdf"></iframe>`;
  assert.equal(extractResourceDownloadUrl(crossOriginHtml, `${origin}/mod/resource/view.php?id=1`, origin), null);

  // End-to-end download against a local loopback mock server.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-unwrap-test-'));
  let hits = 0;
  const mock = http.createServer((req, res) => {
    hits += 1;
    if (req.url === '/mod/resource/view.php?id=10') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<div class="resourceworkaround"><a href="/pluginfile.php/10/mod_resource/content/1/handbook.pdf">handbook.pdf</a></div>`,
      );
      return;
    }
    if (req.url === '/pluginfile.php/10/mod_resource/content/1/handbook.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="handbook.pdf"',
      });
      res.end(Buffer.from('%PDF-1.4 fake'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const port = (mock.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const scan: CourseScanResult = {
      course: { id: 5, fullname: 'Unwrap Test', viewUrl: `${baseUrl}/course/view.php?id=5` },
      source: 'ajax',
      sections: [{ id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '' }],
      items: [
        {
          key: 'course:5:resource:10',
          courseId: 5,
          courseName: 'Unwrap Test',
          sectionPath: ['01 Week 1'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Handbook',
          relativePath: '01 Week 1/Handbook',
          url: `${baseUrl}/mod/resource/view.php?id=10`,
          filenameFromResponse: true,
        },
      ],
      warnings: [],
      scannedAt: new Date().toISOString(),
    };
    const summary = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(summary.downloaded, 1, JSON.stringify(summary.errors));
    assert.equal(summary.failed, 0);
    assert.equal(hits, 2); // 1 wrapper HTML + 1 binary PDF (no wasted retries)
    const saved = await fs.readFile(path.join(tmpDir, 'Unwrap Test', '01 Week 1', 'Handbook.pdf'), 'utf8');
    assert.equal(saved, '%PDF-1.4 fake');
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('scanner: parseCourseDom extracts Moodle 4.5 [data-for="sectioninfo"] summaries without bleeding across sections', () => {
  const html = `
    <html><body>
      <li class="section course-section main" id="section-1" data-sectionid="101" data-section="1">
        <div class="course-section-header"><h3 class="sectionname">Week 1</h3></div>
        <div class="content">
          <div data-for="sectioninfo" class="course-description-item summarytext">
            <div class="description"><p>Parent week summary text.</p></div>
          </div>
          <li class="section delegated-section" id="section-2" data-sectionid="102" data-section="2">
            <div class="course-section-header"><h4 class="sectionname">Readings</h4></div>
            <div class="content">
              <div data-for="sectioninfo"><div class="summarytext"><p>Nested reading notes.</p></div></div>
            </div>
          </li>
        </div>
      </li>
    </body></html>`;
  const dom = parseCourseDom(html, 'https://lms.example.edu');
  assert.match(dom.sectionSummaries.get('101') ?? '', /Parent week summary text/);
  assert.match(dom.sectionSummaries.get('102') ?? '', /Nested reading notes/);
  assert.match(dom.sectionSummariesByNumber.get(1) ?? '', /Parent week summary text/);

  // Verify data-id (DB ID) takes priority over data-sectionid (section number), and both keys work.
  const mismatchHtml = `
    <html><body>
      <li class="section course-section main" id="section-3" data-sectionid="3" data-id="555" data-section="3">
        <div class="course-section-header"><h3 class="sectionname">Week 3</h3></div>
        <div class="content">
          <div data-for="sectioninfo"><div class="summarytext"><p>Real DB ID summary.</p></div></div>
        </div>
      </li>
    </body></html>`;
  const mismatchDom = parseCourseDom(mismatchHtml, 'https://lms.example.edu');
  assert.match(mismatchDom.sectionSummaries.get('555') ?? '', /Real DB ID summary/);
  assert.match(mismatchDom.sectionSummaries.get('3') ?? '', /Real DB ID summary/);
  assert.match(mismatchDom.sectionSummariesByNumber.get(3) ?? '', /Real DB ID summary/);

  // Direct uploaded .html/.htm files on /pluginfile.php/ are allowed (login pages & wrappers are not).
  assert.equal(isDirectHtmlFileResource('https://lms.example.edu/pluginfile.php/3855/mod_resource/content/1/W06.html', false), true);
  assert.equal(isDirectHtmlFileResource('https://lms.example.edu/pluginfile.php/3855/mod_resource/content/1/W06.html', true), false);
  assert.equal(isDirectHtmlFileResource('https://lms.example.edu/mod/resource/view.php?id=1874', false), false);
});

test('naming: preserves real file extension when Moodle title ends in a date or dotted tech name', () => {
  assert.equal(
    formatLayeredFileName({
      courseName: 'Mobile App Dev',
      siteTitle: 'UG Academic Calendar FEUC-UCA AY 2026-2027 - 10.10.2026',
      originalFilename: 'UG Academic Calendar FEUC-UCA AY 2026-2027 - 10.10.2026.pdf',
      orderIndex: 9,
    }, { indexFiles: true }),
    '09 UG Academic Calendar FEUC-UCA AY 2026-2027 - 10.10.2026.pdf',
  );
  assert.equal(
    formatLayeredFileName({
      courseName: 'Web Dev',
      siteTitle: 'Week 3 - Intro to Node.js',
      originalFilename: 'week3_node.pptx',
    }),
    'Week 3 - Intro to Node.js.pptx',
  );
  assert.equal(
    formatLayeredFileName({
      courseName: 'Web Dev',
      siteTitle: 'Syllabus.pdf',
      originalFilename: 'syllabus_final.pdf',
    }),
    'Syllabus.pdf',
  );
});

test('scanner: inline folder extraction and skipKnownModules save HTTP requests while keeping indexes complete', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-opt-test-'));
  const hits: string[] = [];
  const mock = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    hits.push(reqUrl);
    if (reqUrl === '/course/view.php?id=99') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><head><title>Opt Course</title></head><body>
          <script>var M = { cfg: { "sesskey": "tok123" } };</script>
          <h1>Opt Course</h1>
          <li class="section" id="section-1" data-id="501" data-section="1">
            <h3 class="sectionname">Week 1</h3>
            <ul class="section">
              <li class="activity modtype_folder" data-id="1001">
                <a class="aalink" href="/mod/folder/view.php?id=1001"><span class="instancename">Inline Folder</span></a>
                <div class="foldertree">
                  <a href="/pluginfile.php/10/mod_folder/content/0/slides.pdf">slides.pdf</a>
                </div>
              </li>
              <li class="activity modtype_folder" data-id="1002">
                <a class="aalink" href="/mod/folder/view.php?id=1002"><span class="instancename">Remote Folder</span></a>
              </li>
              <li class="activity modtype_page" data-id="1003">
                <a class="aalink" href="/mod/page/view.php?id=1003"><span class="instancename">Reading Page</span></a>
              </li>
            </ul>
          </li>
        </body></html>`);
      return;
    }
    if (reqUrl.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        error: false,
        data: JSON.stringify({
          section: [{ id: 501, number: 1, title: 'Week 1', uservisible: true }],
          cm: [
            { id: 1001, name: 'Inline Folder', module: 'folder', url: '/mod/folder/view.php?id=1001', sectionid: 501, uservisible: true },
            { id: 1002, name: 'Remote Folder', module: 'folder', url: '/mod/folder/view.php?id=1002', sectionid: 501, uservisible: true },
            { id: 1003, name: 'Reading Page', module: 'page', url: '/mod/page/view.php?id=1003', sectionid: 501, uservisible: true },
          ],
        }),
      }]));
      return;
    }
    if (reqUrl === '/mod/folder/view.php?id=1002') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<div class="foldertree"><a href="/pluginfile.php/11/mod_folder/content/0/lab.pdf">lab.pdf</a></div>`);
      return;
    }
    if (reqUrl === '/mod/page/view.php?id=1003') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<div id="region-main"><div role="main"><p>Hello reading.</p></div></div>`);
      return;
    }
    if (reqUrl.startsWith('/pluginfile.php/')) {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(Buffer.from('%PDF-1.4 ok'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const course = { id: 99, fullname: 'Opt Course', viewUrl: `${baseUrl}/course/view.php?id=99` };

    // First scan: Inline Folder (1001) must NOT trigger a GET /mod/folder/view.php?id=1001!
    const scan1 = await scanCourse(client, course, { outDir: tmpDir });
    assert.equal(hits.includes('/mod/folder/view.php?id=1001'), false);
    assert.equal(hits.includes('/mod/folder/view.php?id=1002'), true);
    assert.equal(hits.includes('/mod/page/view.php?id=1003'), true);
    assert.equal(scan1.items.length, 3);

    const sync1 = await syncCourses(client, [scan1], { outDir: tmpDir });
    assert.equal(sync1.downloaded, 3);
    assert.equal(sync1.failed, 0);

    // Second scan with skipKnownModules: Remote Folder (1002) and Reading Page (1003) are skipped (0 mod GETs!).
    hits.length = 0;
    const scan2 = await scanCourse(client, course, { outDir: tmpDir, skipKnownModules: true });
    assert.equal(hits.some((u) => u.startsWith('/mod/')), false, `Unexpected /mod/ requests: ${hits.join(', ')}`);
    assert.equal(scan2.items.length, 3);

    // Syncing scan2 skips all 3 items cleanly with 0 errors and keeps named indexes complete.
    const sync2 = await syncCourses(client, [scan2], { outDir: tmpDir });
    assert.equal(sync2.skipped, 3);
    assert.equal(sync2.failed, 0);
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('logger & obsidian: preserves cookieNames metadata and cleans legacy summary files on write', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-cleanup-test-'));
  try {
    const log = createRunLogger({ dir: tmpDir, label: 'meta' });
    log.info('auth', 'login.ok', { cookieNames: ['MoodleSession'], cookieHeader: 'MoodleSession=secret123' });
    log.close();
    const logText = await fs.readFile(log.filePath!, 'utf8');
    assert.match(logText, /"cookieNames":\["MoodleSession"\]/);
    assert.doesNotMatch(logText, /secret123/);

    // Place stale legacy files and verify writeObsidianIndexes removes them alongside new named indexes.
    const courseDir = path.join(tmpDir, 'Demo Course');
    const secDir = path.join(courseDir, '01 Week 1');
    await fs.mkdir(secDir, { recursive: true });
    await fs.writeFile(path.join(courseDir, '_Course Summary.md'), 'old');
    await fs.writeFile(path.join(courseDir, '_Index.md'), 'old');
    await fs.writeFile(path.join(secDir, '_Section Summary.md'), 'old');

    const scan: CourseScanResult = {
      course: { id: 1, fullname: 'Demo Course', viewUrl: 'https://lms.example.edu/course/view.php?id=1' },
      source: 'ajax',
      courseSummaryHtml: '<p>Course overview.</p>',
      sections: [{ id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '<p>Week 1 intro.</p>' }],
      items: [],
      warnings: [],
      scannedAt: new Date().toISOString(),
    };
    const indexes = buildObsidianIndexes([scan], 'https://lms.example.edu');
    await writeObsidianIndexes(tmpDir, indexes);

    await assert.rejects(() => fs.access(path.join(courseDir, '_Course Summary.md')));
    await assert.rejects(() => fs.access(path.join(courseDir, '_Index.md')));
    await assert.rejects(() => fs.access(path.join(secDir, '_Section Summary.md')));
    const courseIdx = await fs.readFile(path.join(courseDir, 'Demo Course Index.md'), 'utf8');
    assert.match(courseIdx, /Course overview\./);

    // Parentheses in folder/file names must be percent-encoded so Markdown links never terminate early.
    const parenScan: CourseScanResult = {
      course: { id: 2, fullname: 'Course (copy)', viewUrl: 'https://lms.example.edu/course/view.php?id=2' },
      source: 'ajax',
      sections: [{ id: '1', number: 1, title: 'Week 1 (PWA)', pathParts: ['01 Week 1 (PWA)'], isSubsection: false, summaryHtml: '' }],
      items: [],
      warnings: [],
      scannedAt: new Date().toISOString(),
    };
    const parenIdx = buildObsidianIndexes([parenScan], 'https://lms.example.edu');
    const rootMd = parenIdx.find((f) => f.relPath === 'Moodle Archive Index.md')?.content ?? '';
    assert.match(rootMd, /Course%20%28copy%29\/Course%20%28copy%29%20Index\.md/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('naming & scanner: enhanced noise cleaning protects code/data snake_case and tidies docs, folders, labels, and URLs', () => {
  // Documents & folders: colons -> " - ", "?" -> " - ", "·" -> " - ", underscores -> spaces, copy markers stripped.
  assert.equal(
    formatLayeredFileName(
      { courseName: 'AI', siteTitle: 'AI for Creativity: Full Submission Instructions', originalFilename: 'a.pdf' },
      { cleanHumanNoise: true },
    ),
    'AI for Creativity - Full Submission Instructions.pdf',
  );
  assert.equal(
    formatLayeredFileName(
      { courseName: 'AI', siteTitle: 'Week_2_Mobile_Application_Development.pptx' },
      { cleanHumanNoise: true },
    ),
    'Week 2 Mobile Application Development.pptx',
  );
  assert.equal(
    formatFolderSegment('Week 04 · Exploratory Data Analysis (copy)', 6, {
      fileNameSource: 'site',
      indexFolders: true,
      indexFiles: false,
      indexPadWidth: 2,
      prefixWithCourse: false,
      courseLabelMode: 'fullname',
      customCourseLabel: '',
      separator: ' - ',
      customTemplate: '',
      cleanHumanNoise: true,
    }),
    '06 Week 04 - Exploratory Data Analysis',
  );
  // Code & dataset files MUST preserve snake_case so notebook imports never break.
  assert.equal(
    formatLayeredFileName(
      { courseName: 'AI', siteTitle: 'used_cars_data.csv' },
      { cleanHumanNoise: true },
    ),
    'used_cars_data.csv',
  );
  assert.equal(
    formatLayeredFileName(
      { courseName: 'AI', siteTitle: 'W01_A_Demo_Notebook (1).ipynb' },
      { cleanHumanNoise: true },
    ),
    'W01_A_Demo_Notebook.ipynb',
  );

  // Word-boundary label titles & readable raw-URL labels.
  assert.equal(
    buildCleanLabelTitle('<p>I4Creativity: How to submit your portfolio (deadline 9 January 2027)</p>', 'Note 1'),
    'I4Creativity: How to submit your portfolio',
  );
  assert.equal(trimAtWordBoundary('Dear students, Project selection for AI for Creativity starts now', 45), 'Dear students, Project selection for AI for');
  assert.equal(
    readableLinkLabel('https://www.mongodb.com/try/download/compass', new URL('https://www.mongodb.com/try/download/compass')),
    'mongodb.com - try download compass',
  );
});

test('manifest & server: customization preferences auto-save and reload cleanly across GUI restarts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-prefs-test-'));
  try {
    const srv1 = await startGuiServer({ port: 0, outDir: tmpDir });
    try {
      const res = await fetch(`${srv1.url}/api/naming/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          naming: { cleanHumanNoise: true, indexFiles: true, separator: ' _ ' },
          filters: { quiz: false },
          linkFormat: 'html',
          includeHtmlSnapshots: true,
          concurrency: 3,
          skipKnownModules: true,
        }),
      });
      assert.equal(res.status, 200);
    } finally {
      await srv1.close();
    }

    const rawSettings = await fs.readFile(getSettingsPath(tmpDir), 'utf8');
    assert.doesNotMatch(rawSettings, /password|cookie|sesskey|http/i);
    const loaded = await loadSavedPreferences(tmpDir);
    assert.equal(loaded?.naming.cleanHumanNoise, true);
    assert.equal(loaded?.naming.indexFiles, true);
    assert.equal(loaded?.filters.quiz, false);
    assert.equal(loaded?.linkFormat, 'html');
    assert.equal(loaded?.includeHtmlSnapshots, true);
    assert.equal(loaded?.concurrency, 3);
    assert.equal(loaded?.skipKnownModules, true);

    // Second server instance restores saved preferences automatically on startup.
    const srv2 = await startGuiServer({ port: 0, outDir: tmpDir });
    try {
      const statusRes = await fetch(`${srv2.url}/api/status`);
      const status = (await statusRes.json()) as {
        naming: { cleanHumanNoise: boolean; indexFiles: boolean };
        linkFormat: string;
        concurrency: number;
        skipKnownModules: boolean;
      };
      assert.equal(status.naming.cleanHumanNoise, true);
      assert.equal(status.naming.indexFiles, true);
      assert.equal(status.linkFormat, 'html');
      assert.equal(status.concurrency, 3);
      assert.equal(status.skipKnownModules, true);
    } finally {
      await srv2.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader: format changes upgrade/rename locally without re-downloading and purge legacy/duplicate files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-upgrade-test-'));
  let downloadHits = 0;
  const mock = http.createServer((req, res) => {
    downloadHits += 1;
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Week_1_Intro_Slides.pdf"',
    });
    res.end(Buffer.from('%PDF-1.4 same-bytes'));
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const makeScan = (naming: Partial<Parameters<typeof formatLayeredFileName>[1]>, linkFormat: 'url' | 'html'): CourseScanResult => {
      const linkExp = buildLinkExport('Course Portal', 'https://example.org', linkFormat);
      const linkName = formatLayeredFileName({ courseName: 'Demo', siteTitle: 'Course Portal', ext: `.${linkExp.ext}`, orderIndex: 2 }, naming);
      const pdfName = formatLayeredFileName({ courseName: 'Demo', siteTitle: 'Week_1_Intro_Slides', orderIndex: 1 }, naming);
      return {
        course: { id: 42, fullname: 'Demo', viewUrl: `${baseUrl}/course/view.php?id=42` },
        source: 'ajax',
        sections: [{ id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '' }],
        items: [
          {
            key: 'course:42:resource:1',
            courseId: 42,
            courseName: 'Demo',
            orderIndex: 1,
            sectionPath: ['01 Week 1'],
            moduleType: 'resource',
            kind: 'file',
            title: 'Week_1_Intro_Slides',
            relativePath: `01 Week 1/${pdfName}`,
            url: `${baseUrl}/mod/resource/view.php?id=1`,
            filenameFromResponse: true,
          },
          {
            key: 'course:42:url:2',
            courseId: 42,
            courseName: 'Demo',
            orderIndex: 2,
            sectionPath: ['01 Week 1'],
            moduleType: 'url',
            kind: 'link',
            title: 'Course Portal',
            relativePath: `01 Week 1/${linkName}`,
            url: 'https://example.org',
            content: linkExp.content,
            contentHash: 'link-' + linkFormat,
            sizeBytes: Buffer.byteLength(linkExp.content, 'utf8'),
          },
        ],
        warnings: [],
        scannedAt: new Date().toISOString(),
      };
    };

    // Initial sync: default format (underscores kept, links as .url).
    const initialNaming = { cleanHumanNoise: false, indexFiles: false };
    const first = await syncCourses(client, [makeScan(initialNaming, 'url')], {
      outDir: tmpDir,
      naming: initialNaming,
      linkFormat: 'url',
    });
    assert.equal(first.downloaded, 2);
    assert.equal(downloadHits, 1);
    const oldPdf = path.join(tmpDir, 'Demo', '01 Week 1', 'Week_1_Intro_Slides.pdf');
    const oldLink = path.join(tmpDir, 'Demo', '01 Week 1', 'Course Portal.url');
    await fs.access(oldPdf);
    await fs.access(oldLink);

    // Plant a legacy file, a byte-identical "(2)" duplicate, a DIFFERENT "(2)" file (must NOT be purged), and a user file.
    const secDir = path.join(tmpDir, 'Demo', '01 Week 1');
    await fs.writeFile(path.join(secDir, '_Section Summary.md'), 'legacy');
    await fs.writeFile(path.join(secDir, '01 Week 1 Intro Slides (2).pdf'), Buffer.from('%PDF-1.4 same-bytes'));
    await fs.writeFile(path.join(secDir, '01 Week 1 Intro Slides (3).pdf'), Buffer.from('%PDF-1.4 DIFFERENT-CONTENT'));
    await fs.writeFile(path.join(tmpDir, 'TODO.md'), 'keep user notes');

    // Change format: enable cleanHumanNoise + indexFiles + switch linkFormat to html!
    const nextNaming = { cleanHumanNoise: true, indexFiles: true };
    assert.notEqual(computeFormatSignature(initialNaming, 'url'), computeFormatSignature(nextNaming, 'html'));

    // Dry-run detects format change and previews the local migration.
    const dry = await syncCourses(client, [makeScan(nextNaming, 'html')], {
      outDir: tmpDir,
      dryRun: true,
      naming: nextNaming,
      linkFormat: 'html',
    });
    assert.equal(dry.courses[0]?.formatChanged, true);
    assert.equal(dry.courses[0]?.migratedItems, 1);

    // Sync upgrades PDF via local rename (0 extra HTTP downloads!), upgrades link .url -> .html, and purges old/duplicate files.
    const second = await syncCourses(client, [makeScan(nextNaming, 'html')], {
      outDir: tmpDir,
      naming: nextNaming,
      linkFormat: 'html',
    });
    assert.equal(downloadHits, 1, 'PDF must be renamed locally with 0 extra HTTP requests');
    assert.equal(second.migrated, 1);
    assert.equal(second.downloaded, 1); // only the newly formatted .html link
    assert.equal(second.purged >= 2, true); // old .url + byte-identical (2) duplicate (+ legacy summary)

    // Verify new files exist, old/duplicate files are gone, and distinct/user files are preserved.
    await fs.access(path.join(secDir, '01 Week 1 Intro Slides.pdf'));
    await fs.access(path.join(secDir, '02 Course Portal.html'));
    await assert.rejects(() => fs.access(oldPdf));
    await assert.rejects(() => fs.access(oldLink));
    await assert.rejects(() => fs.access(path.join(secDir, '_Section Summary.md')));
    await assert.rejects(() => fs.access(path.join(secDir, '01 Week 1 Intro Slides (2).pdf')));
    await fs.access(path.join(secDir, '01 Week 1 Intro Slides (3).pdf')); // different content -> preserved!
    await fs.access(path.join(tmpDir, 'TODO.md')); // user file -> preserved!
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('obsidian, naming & downloader: empty descriptor [!NOTE], colon-without-space cleaning, stale index purge, and empty forum omission', async () => {
  // Colon-without-space cleaning ("Week:5 Deep Learning" -> "Week - 5 Deep Learning", preserving "23:59" -> "23-59").
  assert.equal(cleanHumanErrorNoise('Week:5 Deep Learning', { isFolder: true }), 'Week - 5 Deep Learning');
  assert.equal(cleanHumanErrorNoise('Week 7:Computer Vision', { isFolder: true }), 'Week 7 - Computer Vision');
  assert.equal(cleanHumanErrorNoise('Deadline 23:59', { isFolder: true }), 'Deadline 23-59');

  // Empty course/section/subsection descriptions render [!NOTE] callout blocks above ---.
  const emptyScan: CourseScanResult = {
    course: { id: 77, fullname: 'Empty Desc Course', viewUrl: 'https://lms.example.edu/course/view.php?id=77' },
    source: 'ajax',
    courseSummaryHtml: '',
    sections: [
      { id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '' },
      { id: '2', number: 2, title: 'Readings', pathParts: ['01 Week 1', '01 Readings'], parentId: '1', isSubsection: true, summaryHtml: '' },
    ],
    items: [],
    notedForms: [{ sectionPath: ['01 Week 1'], title: 'Announcements', moduleType: 'forum', note: 'empty forum — no discussions yet' }],
    warnings: [],
    scannedAt: new Date().toISOString(),
  };
  const indexes = buildObsidianIndexes([emptyScan], 'https://lms.example.edu');
  const byPath = new Map(indexes.map((f) => [f.relPath, f.content]));
  assert.match(byPath.get('Empty Desc Course/Empty Desc Course Index.md') ?? '', /> \[!NOTE\]\n> \*No course description was provided on Moodle\.\*/);
  assert.match(byPath.get('Empty Desc Course/01 Week 1/01 Week 1 Index.md') ?? '', /> \[!NOTE\]\n> \*No description was provided on Moodle for this section\.\*/);
  assert.match(byPath.get('Empty Desc Course/01 Week 1/01 Week 1 Index.md') ?? '', /Announcements \*\(empty forum — no discussions yet\)\*/);
  assert.match(byPath.get('Empty Desc Course/01 Week 1/01 Readings/01 Readings Index.md') ?? '', /> \[!NOTE\]\n> \*No description was provided on Moodle for this subsection\.\*/);

  // Stale renamed "<Old Section> Index.md" & legacy "_Description.md" inside an old ghost folder are purged cleanly.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-orphan-test-'));
  try {
    const ghostDir = path.join(tmpDir, 'Empty Desc Course', '01 Old_Week_1');
    await fs.mkdir(ghostDir, { recursive: true });
    await fs.writeFile(path.join(ghostDir, '01 Old_Week_1 Index.md'), '# stale');
    await fs.writeFile(path.join(ghostDir, '_Description.md'), '# old underscore');

    const client = new MoodleClient({ baseUrl: 'https://lms.example.edu' });
    const summary = await syncCourses(client, [emptyScan], { outDir: tmpDir });
    assert.equal(summary.purged >= 2, true);
    await assert.rejects(() => fs.access(ghostDir), 'Ghost section folder should be pruned once stale index is purged');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('zip: packages clean archive excluding audit/tool metadata via CLI helper and GUI endpoint', async () => {
  assert.equal(isExcludedFromZip('_audit.json', false), true);
  assert.equal(isExcludedFromZip('Course/_audit.json', false), true);
  assert.equal(isExcludedFromZip('.moodle-archiver-manifest.json', false), true);
  assert.equal(isExcludedFromZip('.obsidian/workspace.json', false), true);
  assert.equal(isExcludedFromZip('moodle-archive-2026-12-21.zip', false), true);
  assert.equal(isExcludedFromZip('Course/01 Week 1/Food_Data.zip', false), false);
  assert.equal(isExcludedFromZip('Course/01 Week 1/Assessment Instructions.md', false), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-zip-test-'));
  try {
    const outDir = path.join(tmpDir, 'courses');
    const secDir = path.join(outDir, 'AI Course', '01 Week 1');
    await fs.mkdir(secDir, { recursive: true });
    await fs.mkdir(path.join(outDir, '.obsidian'), { recursive: true });

    await fs.writeFile(path.join(outDir, 'Moodle Archive Index.md'), '# Archive\n');
    await fs.writeFile(path.join(secDir, 'Notes.md'), 'Hello world from Moodle Archiver! '.repeat(20));
    await fs.writeFile(path.join(secDir, 'Slides.pdf'), Buffer.from('%PDF-1.4 binary-slide'));
    await fs.writeFile(path.join(outDir, 'AI Course', '_audit.json'), '{"secret":"audit"}');
    await fs.writeFile(path.join(outDir, '.moodle-archiver-manifest.json'), '{}');
    await fs.writeFile(path.join(outDir, '.moodle-archiver-settings.json'), '{}');
    await fs.writeFile(path.join(outDir, '.obsidian', 'app.json'), '{}');

    const zipOut = path.join(tmpDir, 'clean-export.zip');
    const summary = await createCleanZipFile(outDir, zipOut);
    assert.equal(summary.fileCount, 3);
    assert.equal(summary.excludedCount >= 4, true);

    const zipBuf = await fs.readFile(zipOut);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50); // Local file header magic PK\x03\x04
    const zipStr = zipBuf.toString('latin1');
    assert.match(zipStr, /Moodle Archive Index\.md/);
    assert.match(zipStr, /AI Course\/01 Week 1\/Notes\.md/);
    assert.match(zipStr, /AI Course\/01 Week 1\/Slides\.pdf/);
    assert.doesNotMatch(zipStr, /_audit\.json|\.moodle-archiver-|\.obsidian/);

    // Verify GUI POST /api/archive/zip streams a valid clean ZIP over loopback.
    const srv = await startGuiServer({ port: 0, outDir });
    try {
      const res = await fetch(`${srv.url}/api/archive/zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outDir }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/zip');
      const streamed = Buffer.from(await res.arrayBuffer());
      assert.equal(streamed.readUInt32LE(0), 0x04034b50);
      assert.doesNotMatch(streamed.toString('latin1'), /_audit\.json|\.moodle-archiver-/);
    } finally {
      await srv.close();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader & logger: logs explicit format-upgrade and content-update events for inline documents/notes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-doclog-test-'));
  const logDir = path.join(tmpDir, 'logs');
  const outDir = path.join(tmpDir, 'courses');
  const logger = createRunLogger({ dir: logDir, label: 'upgrade-log' });
  try {
    const client = new MoodleClient({ baseUrl: 'https://lms.example.edu', logger });
    const makeNoteScan = (relPath: string, content: string, hash: string): CourseScanResult => ({
      course: { id: 12, fullname: 'Log Course', viewUrl: 'https://lms.example.edu/course/view.php?id=12' },
      source: 'ajax',
      sections: [{ id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '', viewUrl: 'https://lms.example.edu/course/section.php?id=1' }],
      items: [
        {
          key: 'course:12:assign-instructions:5',
          courseId: 12,
          courseName: 'Log Course',
          sectionPath: ['01 Week 1'],
          moduleType: 'assign',
          kind: 'markdown',
          title: 'Essay 1 — Instructions',
          relativePath: relPath,
          content,
          contentHash: hash,
          sizeBytes: Buffer.byteLength(content, 'utf8'),
        },
      ],
      warnings: [],
      scannedAt: new Date().toISOString(),
    });

    // 1. Initial save -> item.saved
    await syncCourses(client, [makeNoteScan('01 Week 1/Essay 1/_Assessment Instructions.md', '# Essay 1\nv1\n', 'h1')], { outDir });

    // 2. Content update at same path -> item.updated
    const events2: string[] = [];
    await syncCourses(client, [makeNoteScan('01 Week 1/Essay 1/_Assessment Instructions.md', '# Essay 1\nv2\n', 'h2')], {
      outDir,
      onProgress: (ev) => { if (ev.changeKind) events2.push(ev.changeKind); },
    });
    assert.deepEqual(events2, ['updated']);

    // 3. Naming/format upgrade to non-underscore filename -> item.format-upgraded (logged explicitly with from -> to)
    const events3: Array<{ kind?: string; prev?: string; next?: string }> = [];
    await syncCourses(client, [makeNoteScan('01 Week 1/Essay 1/Assessment Instructions.md', '# Essay 1\nv3\n', 'h3')], {
      outDir,
      onProgress: (ev) => {
        if (ev.changeKind) events3.push({ kind: ev.changeKind, prev: ev.previousPath, next: ev.savedPath });
      },
    });
    assert.equal(events3[0]?.kind, 'format-upgraded');
    assert.match(events3[0]?.prev ?? '', /_Assessment Instructions\.md$/);
    assert.match(events3[0]?.next ?? '', /\/Assessment Instructions\.md$/);

    logger.close();
    const logContent = await fs.readFile(logger.filePath!, 'utf8');
    assert.match(logContent, /"event":"item\.saved"/);
    assert.match(logContent, /"event":"item\.updated"/);
    assert.match(logContent, /"event":"item\.format-upgraded"/);
    assert.match(logContent, /_Assessment Instructions\.md/);
  } finally {
    logger.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('zip: formats custom date-aware ZIP names and excludes personal progress while preserving deadlines', async () => {
  const fixedNow = new Date(2026, 11, 21, 9, 5); // 2026-12-21 09:05
  assert.equal(formatZipFilename('', { now: fixedNow }), 'Moodle-Archive-2026-12-21.zip');
  assert.equal(formatZipFilename('For Fab', { now: fixedNow }), 'For Fab-2026-12-21.zip');
  assert.equal(formatZipFilename('{course}-{date}', { courseFolders: ['AI Systems'], now: fixedNow }), 'AI Systems-2026-12-21.zip');
  assert.equal(formatZipFilename('Snapshot-{datetime}', { now: fixedNow }), 'Snapshot-2026-12-21_0905.zip');
  assert.equal(formatCompactDate('Tuesday, 10 November 2026, 2:59 PM'), '10 Nov 2026, 2:59 PM');

  assert.equal(isPersonalProgressFile('AI/01 Week 1/Essay/Graded Feedback.md'), true);
  assert.equal(isPersonalProgressFile('AI/01 Week 1/Essay/Feedback/marked.pdf'), true);
  assert.equal(isPersonalProgressFile('AI/01 Week 1/Quiz 1/Attempt 1.html'), true);
  assert.equal(isPersonalProgressFile('AI/01 Week 1/Essay/Assessment Instructions.md'), false);
  assert.equal(isPersonalProgressFile('AI/01 Week 1/Essay/Brief/brief.pdf'), false);

  const sanitizedInstr = sanitizeMarkdownForSharing(
    'AI/01 Week 1/Essay/Assessment Instructions.md',
    [
      '# Essay 1',
      '## Deadlines',
      '- **Opened:** Tuesday, 10 November 2026, 12:00 AM',
      '- **Due:** Friday, 15 January 2027, 12:00 AM',
      '- **Time remaining:** Assignment was submitted 5 days 7 hours early',
      '- **Last modified:** Wednesday, 11 November 2026, 4:00 PM',
      '## Instructions',
      'Write a 2000-word essay.',
    ].join('\n'),
  );
  assert.match(sanitizedInstr, /\*\*Due:\*\* Friday, 15 January 2027/);
  assert.match(sanitizedInstr, /\*\*Opened:\*\*/);
  assert.doesNotMatch(sanitizedInstr, /Time remaining|submitted 5 days|Last modified/i);

  const sanitizedIdx = sanitizeMarkdownForSharing(
    'AI/AI Index.md',
    [
      '## Assessments & Deadlines',
      '',
      '| Assessment | Due | Status | Grade | Files |',
      '| --- | --- | --- | --- | --- |',
      '| Essay 1 | 15 Jan 2027 | Submitted | 95 / 100 | [Instructions](01/Assessment%20Instructions.md) · [Feedback](01/Graded%20Feedback.md) |',
      '- [Essay 1 — Instructions](01/Assessment%20Instructions.md)',
      '- [Essay 1 — Graded Feedback](01/Graded%20Feedback.md)',
    ].join('\n'),
  );
  assert.match(sanitizedIdx, /\| Assessment \| Due \| Files \|/);
  assert.match(sanitizedIdx, /\| Essay 1 \| 15 Jan 2027 \| \[Instructions\]\(01\/Assessment%20Instructions\.md\) \|/);
  assert.doesNotMatch(sanitizedIdx, /Submitted|95 \/ 100|Graded%20Feedback\.md/);

  // End-to-end ZIP export with excludePersonal: true leaves local disk untouched and strips personal files in ZIP.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-share-zip-'));
  try {
    const outDir = path.join(tmpDir, 'courses');
    const assignDir = path.join(outDir, 'AI', '01 Week 1', '01 Essay');
    await fs.mkdir(path.join(assignDir, 'Feedback'), { recursive: true });
    await fs.writeFile(
      path.join(assignDir, 'Assessment Instructions.md'),
      '# Essay\n- **Due:** 15 Jan 2027\n- **Time remaining:** Assignment was submitted 2 days early\n',
    );
    await fs.writeFile(path.join(assignDir, 'Graded Feedback.md'), '# Feedback\nGrade: 98/100\n');
    await fs.writeFile(path.join(assignDir, 'Feedback', 'annotated.pdf'), Buffer.from('%PDF-1.4 secret-grade'));

    const zipOut = path.join(tmpDir, 'share-safe.zip');
    const summary = await createCleanZipFile(outDir, zipOut, { excludePersonal: true });
    assert.equal(summary.fileCount, 1); // only Assessment Instructions.md
    assert.equal(summary.excludedCount >= 2, true);
    assert.equal(summary.sanitizedCount, 1);

    // Local disk files MUST remain untouched.
    await fs.access(path.join(assignDir, 'Graded Feedback.md'));
    const localInstr = await fs.readFile(path.join(assignDir, 'Assessment Instructions.md'), 'utf8');
    assert.match(localInstr, /submitted 2 days early/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('obsidian & html: encodeMarkdownPath round-trips through decodeURI (Obsidian Graph View) and withMoodleSourceLink adds source links', async () => {
  // Obsidian resolves Markdown links via decodeURI(), which does NOT decode %26 (&) or %2C (,).
  const cases = [
    '00 General/07 Academic Research & Journals.md',
    '02 Announcements/01 I4Creativity - How to submit your portfolio (deadline 9 January 2027, 23-59).md',
    '02 Section 1 - Portfolio & Research Skills/01 Notes + Summary.md',
  ];
  for (const raw of cases) {
    const encoded = encodeMarkdownPath(raw);
    assert.equal(encoded.includes(' '), false, `spaces must be encoded: ${encoded}`);
    assert.equal(encoded.includes('%26'), false, `& must stay literal for Obsidian decodeURI: ${encoded}`);
    assert.equal(encoded.includes('%2C'), false, `, must stay literal for Obsidian decodeURI: ${encoded}`);
    assert.equal(decodeURI(encoded), raw, `decodeURI must recover exact path: ${encoded}`);
    assert.equal(decodeURIComponent(encoded), raw, `decodeURIComponent must also recover exact path: ${encoded}`);
  }

  // withMoodleSourceLink inserts link cleanly under # Heading and avoids duplicates.
  const linked = withMoodleSourceLink('# Research & Journals\n\n- Google Scholar\n', 'https://lms.example.edu/mod/page/view.php?id=7', 'Open Page on Moodle');
  assert.match(linked, /^# Research & Journals\n\n\[Open Page on Moodle\]\(https:\/\/lms\.example\.edu\/mod\/page\/view\.php\?id=7\)\n\n---\n\n- Google Scholar/);
  assert.equal(withMoodleSourceLink(linked, 'https://lms.example.edu/mod/page/view.php?id=7', 'Open Page on Moodle'), linked);

  // Forum export deduplicates repeated discussion title headings/authors and links back to Moodle.
  const mock = http.createServer((req, res) => {
    if (req.url === '/course/view.php?id=55') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><script>var M={cfg:{"sesskey":"sk"}};</script><h1>Forum Test</h1></body></html>');
      return;
    }
    if (req.url?.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        error: false,
        data: JSON.stringify({
          section: [{ id: 1, number: 0, title: 'General', uservisible: true }],
          cm: [{ id: 10, name: 'Announcements', module: 'forum', url: '/mod/forum/view.php?id=10', sectionid: 1, uservisible: true }],
        }),
      }]));
      return;
    }
    if (req.url === '/mod/forum/view.php?id=10') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<div id="region-main"><a href="/mod/forum/discuss.php?d=45">How to submit (deadline 9 Jan, 23:59)</a></div>');
      return;
    }
    if (req.url === '/mod/forum/discuss.php?d=45') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <article class="forum-post-container">
          <div data-region-content="forum-post-core-subject">How to submit (deadline 9 Jan, 23:59)</div>
          <a href="/user/view.php?id=2">Dr. Smith</a>
          <div data-region-content="forum-post-core-body">
            <h3>How to submit (deadline 9 Jan, 23:59)</h3>
            <p>by <a href="/user/view.php?id=2">Dr. Smith</a> - Sunday</p>
            <p>Submit via Turnitin.</p>
          </div>
        </article>`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const scan = await scanCourse(client, { id: 55, fullname: 'Forum Test', viewUrl: `${baseUrl}/course/view.php?id=55` });
    const postItem = scan.items.find((it) => it.key === 'course:55:forum:10:d-45:md');
    assert.ok(postItem?.content);
    // Title heading appears only ONCE (no triple H1/H2/H3), includes Moodle link, and keeps post body.
    const headingHits = postItem.content.match(/How to submit \(deadline 9 Jan, 23:59\)/g) ?? [];
    assert.equal(headingHits.length, 1);
    assert.match(postItem.content, /\[Open Discussion on Moodle\]\(/);
    assert.match(postItem.content, /Submit via Turnitin/);
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  }
});

test('cleanup: Markdown body, heading underscores, and glued prefixes stay safe around code, hard breaks & camelCase', () => {
  // 1. Markdown body cleanup
  const dirtyMd = [
    '# 1\\. Week 02_Python_for_Creatives',
    '',
    '**Dr. Smith**  ',
    'Lecturer ',
    '   ',
    '-   **1\\. Task 1** — read\u00A0this',
    '-   Inline code `foo\u00A0bar  **1\\. x**` stays untouched',
    '',
    '```python',
    'x = "a\u00A0b"   ',
    '# 1\\. keep_me_inside_code',
    '```',
    '',
    '',
    '',
    'Done.',
  ].join('\n');

  const cleanedBody = cleanMarkdownBodyText(dirtyMd);
  assert.match(cleanedBody, /^# 1\. Week 02_Python_for_Creatives\n/);
  assert.match(cleanedBody, /\*\*Dr\. Smith\*\*  \nLecturer\n/); // 2-space hard break preserved, stray single space dropped
  assert.match(cleanedBody, /- \*\*1\. Task 1\*\* — read this\n/); // loose list & NBSP & escaped dot cleaned
  assert.match(cleanedBody, /`foo\u00A0bar  \*\*1\\\. x\*\*`/); // inline code untouched
  assert.match(cleanedBody, /x = "a\u00A0b"   \n# 1\\\. keep_me_inside_code/); // fenced block untouched
  assert.equal(/\n{3,}/.test(cleanedBody), false);

  // 2. Heading underscores cleanup
  assert.equal(cleanHeadingTitle('00_Start_Here'), '00 Start Here');
  assert.equal(cleanHeadingTitle('Week 02_Python_for_Creatives'), 'Week 02 Python for Creatives');
  assert.equal(cleanHeadingTitle('Using Uber_Data.csv and `my_var`'), 'Using Uber_Data.csv and `my_var`');
  assert.equal(cleanHeadingTitle('See https://example.com/a_b_c'), 'See https://example.com/a_b_c');

  // 3. Narrow glued academic prefixes (never splits camelCase)
  assert.equal(fixGluedAcademicPrefixes('Week 01What is AI'), 'Week 01 What is AI');
  assert.equal(fixGluedAcademicPrefixes('Module 3Overview'), 'Module 3 Overview');
  assert.equal(fixGluedAcademicPrefixes('iPhone macOS useState IndexedDB andMachine'), 'iPhone macOS useState IndexedDB andMachine');

  // Combined opt-in helper leaves untouched when all flags are false.
  assert.equal(applyMarkdownCleanup(dirtyMd, { cleanMarkdownBody: false, cleanHeadingUnderscores: false, cleanGluedPrefixes: false }), dirtyMd);
});

test('cleanup: deduplicateSectionLabels suppresses high-similarity Label duplicates but protects unique URLs and short notes', () => {
  const sharedText =
    'Please remember to submit your portfolio through the Turnitin submission portal before the final deadline. ' +
    'Include your reflective report, Jupyter notebooks, dataset notes, and visual showcase slides in a single ZIP archive. ' +
    'Late submissions without approved mitigation will incur standard university penalties.';

  const forumItem = {
    key: 'course:1:forum:10:d-1:md',
    courseId: 1,
    courseName: 'AI',
    sectionPath: ['00 Welcome'],
    moduleType: 'forum' as const,
    kind: 'markdown' as const,
    title: 'Announcements — Portfolio',
    relativePath: '00 Welcome/02 Announcements/Portfolio.md',
    url: 'https://lms.example.edu/mod/forum/discuss.php?d=1',
    content: `# Portfolio\n\n[Open Discussion on Moodle](https://lms.example.edu/mod/forum/discuss.php?d=1)\n\n---\n\n*By Dr. Smith*\n\n${sharedText}\n\nSee https://portal.example.edu/submit\n`,
  };
  const dupLabel = {
    key: 'course:1:label:20',
    courseId: 1,
    courseName: 'AI',
    sectionPath: ['00 Welcome'],
    moduleType: 'label' as const,
    kind: 'markdown' as const,
    title: 'How to submit portfolio',
    relativePath: '00 Welcome/Notes/How to submit portfolio.md',
    url: 'https://lms.example.edu/course/view.php?id=1#section-0',
    content: `[Open Section on Moodle](https://lms.example.edu/course/view.php?id=1#section-0)\n\n---\n\nbBy Dr. Smith\n\n${sharedText}\n\nSee https://portal.example.edu/submit\n`,
  };
  const labelWithUniqueLink = {
    ...dupLabel,
    key: 'course:1:label:21',
    title: 'Portfolio with extra rubric link',
    content: `${dupLabel.content}\nBonus rubric: https://rubric.example.edu/extra\n`,
  };
  const shortLabel = {
    ...dupLabel,
    key: 'course:1:label:22',
    title: 'Short reminder',
    content: '[Open Section on Moodle](https://lms.example.edu/course/view.php?id=1#section-0)\n\n---\n\nSubmit your portfolio on Turnitin.\n',
  };

  const noted: Array<{ sectionPath: string[]; title: string; moduleType: string; note?: string }> = [];
  const res = deduplicateSectionLabels([forumItem, dupLabel, labelWithUniqueLink, shortLabel], noted);
  assert.equal(res.suppressed, 1);
  assert.equal(res.items.some((i) => i.key === 'course:1:label:20'), false);
  assert.equal(res.items.some((i) => i.key === 'course:1:label:21'), true, 'label with unique URL must be kept');
  assert.equal(res.items.some((i) => i.key === 'course:1:label:22'), true, 'short label must be kept');
  assert.equal(noted.length, 1);
  assert.match(noted[0]!.note ?? '', /duplicate of forum post/i);
});

test('cleanup: markDuplicates badges read-only by default; dedupeFiles keeps earliest section, protects code/data, and restores locally when disabled', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-dedupe-test-'));
  const pdfBytes = Buffer.from('%PDF-1.4 identical-lecture-slides-content-for-dedupe-test');
  const csvBytes = Buffer.from('col1,col2\n1,2\n3,4\n5,6\n');
  let pdfFetches = 0;

  const mock = http.createServer((req, res) => {
    if (req.url?.includes('slides')) {
      pdfFetches += 1;
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(pdfBytes);
      return;
    }
    if (req.url?.includes('data.csv')) {
      res.writeHead(200, { 'Content-Type': 'text/csv' });
      res.end(csvBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;

  try {
    const client = new MoodleClient({ baseUrl });
    const scan: CourseScanResult = {
      course: { id: 88, fullname: 'Dedupe Course', viewUrl: `${baseUrl}/course/view.php?id=88` },
      source: 'ajax',
      sections: [
        { id: '1', number: 1, title: 'Week 01', pathParts: ['01 Week 01'], isSubsection: false, summaryHtml: '' },
        { id: '2', number: 2, title: 'Week 02', pathParts: ['02 Week 02'], isSubsection: false, summaryHtml: '' },
      ],
      items: [
        {
          key: 'course:88:res:1',
          courseId: 88,
          courseName: 'Dedupe Course',
          orderIndex: 1,
          sectionPath: ['01 Week 01'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Lecture Slides',
          relativePath: '01 Week 01/Slides.pdf',
          url: `${baseUrl}/pluginfile.php/1/slides1.pdf`,
        },
        {
          key: 'course:88:res:2',
          courseId: 88,
          courseName: 'Dedupe Course',
          orderIndex: 1,
          sectionPath: ['02 Week 02'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Lecture Slides Copy',
          relativePath: '02 Week 02/Slides.pdf',
          url: `${baseUrl}/pluginfile.php/2/slides2.pdf`,
        },
        {
          key: 'course:88:csv:1',
          courseId: 88,
          courseName: 'Dedupe Course',
          orderIndex: 2,
          sectionPath: ['01 Week 01'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Uber Data',
          relativePath: '01 Week 01/Uber_Data.csv',
          url: `${baseUrl}/pluginfile.php/1/data.csv`,
        },
        {
          key: 'course:88:csv:2',
          courseId: 88,
          courseName: 'Dedupe Course',
          orderIndex: 2,
          sectionPath: ['02 Week 02'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Uber Data Copy',
          relativePath: '02 Week 02/Uber_Data.csv',
          url: `${baseUrl}/pluginfile.php/2/data.csv`,
        },
      ],
      warnings: [],
      scannedAt: new Date().toISOString(),
    };

    // Pass 1: Default settings (markDuplicates: true, dedupeFiles: false) -> keeps all 4 files, adds read-only notes.
    const r1 = await syncCourses(client, [scan], { outDir: tmpDir });
    assert.equal(r1.downloaded, 4);
    assert.equal(r1.deduplicated, 0);
    await fs.access(path.join(tmpDir, 'Dedupe Course', '01 Week 01', 'Slides.pdf'));
    await fs.access(path.join(tmpDir, 'Dedupe Course', '02 Week 02', 'Slides.pdf'));
    const w2Idx1 = await fs.readFile(path.join(tmpDir, 'Dedupe Course', '02 Week 02', '02 Week 02 Index.md'), 'utf8');
    assert.match(w2Idx1, /\[Lecture Slides Copy\]\(Slides\.pdf\) \*\(same file as 01 Week 01\)\*/);
    assert.match(w2Idx1, /\[Uber Data Copy\]\(Uber_Data\.csv\) \*\(same file as 01 Week 01\)\*/);

    // Pass 2: Turn dedupeFiles ON -> keeps Week 01 Slides.pdf, removes Week 02 Slides.pdf, PROTECTS Uber_Data.csv!
    const r2 = await syncCourses(client, [scan], { outDir: tmpDir, cleanup: { dedupeFiles: true, markDuplicates: true } });
    assert.equal(r2.deduplicated, 1);
    await fs.access(path.join(tmpDir, 'Dedupe Course', '01 Week 01', 'Slides.pdf'));
    await assert.rejects(fs.access(path.join(tmpDir, 'Dedupe Course', '02 Week 02', 'Slides.pdf')));
    await fs.access(path.join(tmpDir, 'Dedupe Course', '02 Week 02', 'Uber_Data.csv')); // code/data protected!
    const w2Idx2 = await fs.readFile(path.join(tmpDir, 'Dedupe Course', '02 Week 02', '02 Week 02 Index.md'), 'utf8');
    assert.match(w2Idx2, /\[Lecture Slides Copy\]\(\.\.\/01%20Week%2001\/Slides\.pdf\) \*\(linked to 01 Week 01\)\*/);
    assert.match(w2Idx2, /\[Uber Data Copy\]\(Uber_Data\.csv\) \*\(same file as 01 Week 01\)\*/);

    // Pass 3: Re-sync with dedupeFiles still ON -> 0 HTTP fetches, link remains intact.
    const fetchesBeforePass3 = pdfFetches;
    const r3 = await syncCourses(client, [scan], { outDir: tmpDir, cleanup: { dedupeFiles: true, markDuplicates: true } });
    assert.equal(pdfFetches, fetchesBeforePass3);
    assert.equal(r3.skipped, 4);

    // Pass 4: Turn dedupeFiles OFF -> restores Week 02/Slides.pdf locally from Week 01 with 0 HTTP fetches!
    const r4 = await syncCourses(client, [scan], { outDir: tmpDir, cleanup: { dedupeFiles: false, markDuplicates: true } });
    assert.equal(pdfFetches, fetchesBeforePass3);
    assert.equal(r4.migrated, 1);
    await fs.access(path.join(tmpDir, 'Dedupe Course', '02 Week 02', 'Slides.pdf'));
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cleanup: SavedPreferences and GUI server persist all 6 cleanup settings with safe defaults', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-cleanup-prefs-'));
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu', outDir: tmpDir });
  try {
    const s1 = await fetch(`${srv.url}/api/status`).then((r) => r.json()) as { cleanup: Record<string, boolean> };
    assert.equal(s1.cleanup.markDuplicates, true);
    assert.equal(s1.cleanup.cleanMarkdownBody, false);
    assert.equal(s1.cleanup.cleanHeadingUnderscores, false);
    assert.equal(s1.cleanup.cleanGluedPrefixes, false);
    assert.equal(s1.cleanup.dedupeFiles, false);
    assert.equal(s1.cleanup.dedupeSectionLabels, false);

    const upd = await fetch(`${srv.url}/api/naming/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cleanup: { cleanMarkdownBody: true, cleanGluedPrefixes: true, dedupeFiles: true },
      }),
    }).then((r) => r.json()) as { cleanup: Record<string, boolean>; preview: Array<{ path: string }> };
    assert.equal(upd.cleanup.markDuplicates, true);
    assert.equal(upd.cleanup.cleanMarkdownBody, true);
    assert.equal(upd.cleanup.cleanGluedPrefixes, true);
    assert.equal(upd.cleanup.dedupeFiles, true);
    assert.match(upd.preview[2]?.path ?? '', /01 Week 01 What is AI/);

    const loaded = await loadSavedPreferences(tmpDir);
    assert.equal(loaded?.cleanup.cleanMarkdownBody, true);
    assert.equal(loaded?.cleanup.cleanGluedPrefixes, true);
    assert.equal(loaded?.cleanup.dedupeFiles, true);
    assert.equal(loaded?.cleanup.markDuplicates, true);
  } finally {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cleanup: cleanExistingArchive cleans Markdown, renames glued prefixes + updates index links, dedupes non-code files & reports kept copy offline', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-offline-cleanup-'));
  try {
    const courseDir = path.join(tmpDir, 'AI Course');
    const sec1 = path.join(courseDir, '01 Week 01What is AI');
    const sec2 = path.join(courseDir, '02 Week 02');
    await fs.mkdir(sec1, { recursive: true });
    await fs.mkdir(sec2, { recursive: true });

    const dupPdf = Buffer.from('%PDF-1.4 shared-slides-payload-for-offline-cleanup');
    const dupCsv = Buffer.from('a,b\n1,2\n3,4\n');
    await fs.writeFile(path.join(sec1, 'Slides.pdf'), dupPdf);
    await fs.writeFile(path.join(sec2, 'Slides.pdf'), dupPdf);
    await fs.writeFile(path.join(sec1, 'data_set.csv'), dupCsv);
    await fs.writeFile(path.join(sec2, 'data_set.csv'), dupCsv);
    await fs.writeFile(
      path.join(sec1, '01 Week 01What is AI Index.md'),
      '# Week 01What_is_AI\n\n-   **1\\. Intro** — read\u00A0notes\n- [Slides](Slides.pdf)\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(sec2, '02 Week 02 Index.md'),
      '# Week 02_Overview\n\n- [Slides](Slides.pdf)\n- [Data](data_set.csv)\n',
      'utf8',
    );

    // Risk descriptions list every active opt-in formatting & cleanup option.
    const risks = describeCleanupRisks({ cleanMarkdownBody: true, dedupeFiles: true }, { cleanHumanNoise: true });
    assert.equal(risks.length, 3);

    // Add a messy non-code filename to verify offline cleanHumanNoise formatting + index link rewrite.
    await fs.writeFile(path.join(sec1, 'Copy of Week_1_Notes (2).pdf'), Buffer.from('unique-notes-pdf'));
    await fs.appendFile(path.join(sec1, '01 Week 01What is AI Index.md'), '- [Notes](Copy%20of%20Week_1_Notes%20%282%29.pdf)\n', 'utf8');

    // Dry-run preview leaves disk untouched.
    const preview = await cleanExistingArchive(tmpDir, {
      dryRun: true,
      naming: { cleanHumanNoise: true },
      cleanup: { cleanMarkdownBody: true, cleanHeadingUnderscores: true, cleanGluedPrefixes: true, dedupeFiles: true },
    });
    assert.equal(preview.renamed, 2); // glued folder + messy PDF
    assert.equal(preview.deduplicated, 1);
    await fs.access(path.join(sec1, 'Slides.pdf'));
    await fs.access(path.join(sec2, 'Slides.pdf'));

    // Apply offline formatting & cleanup.
    const applied = await cleanExistingArchive(tmpDir, {
      naming: { cleanHumanNoise: true },
      cleanup: { cleanMarkdownBody: true, cleanHeadingUnderscores: true, cleanGluedPrefixes: true, dedupeFiles: true },
    });
    assert.equal(applied.renamed, 2);
    assert.equal(applied.deduplicated, 1);
    assert.equal(applied.markdownCleaned >= 2, true);
    assert.equal(applied.duplicateGroups.length, 2); // Slides.pdf (deduplicated) + data_set.csv (marked/protected)
    assert.equal(
      applied.duplicateGroups.some((g) => g.kept === 'AI Course/01 Week 01 What is AI/Slides.pdf' && g.action === 'deduplicated'),
      true,
    );

    // Glued folder + messy PDF + index were renamed cleanly, Markdown cleaned, PDF deduped, CSV protected.
    const renamedSec1 = path.join(courseDir, '01 Week 01 What is AI');
    await fs.access(path.join(renamedSec1, 'Week 1 Notes.pdf'));
    const sec1Idx = await fs.readFile(path.join(renamedSec1, '01 Week 01 What is AI Index.md'), 'utf8');
    assert.match(sec1Idx, /^# Week 01 What is AI\n/);
    assert.match(sec1Idx, /- \*\*1\. Intro\*\* — read notes/);
    assert.match(sec1Idx, /\[Notes\]\(Week%201%20Notes\.pdf\)/);

    await assert.rejects(fs.access(path.join(sec2, 'Slides.pdf')));
    await fs.access(path.join(sec2, 'data_set.csv'));
    const sec2Idx = await fs.readFile(path.join(sec2, '02 Week 02 Index.md'), 'utf8');
    assert.match(sec2Idx, /^# Week 02 Overview\n/);
    assert.match(sec2Idx, /\[Slides\]\(\.\.\/01%20Week%2001%20What%20is%20AI\/Slides\.pdf\) \*\(linked to 01 Week 01 What is AI\)\*/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader: optional maxFileSizeMb skips oversized files cleanly, tracks updated vs new separately, and reports kept duplicates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-cap-updated-'));
  const bigBuf = Buffer.alloc(150_000, 0x41); // ~0.14 MiB
  const smallBuf = Buffer.from('small-ok-file');

  const mock = http.createServer((req, res) => {
    if (req.url === '/big-header.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bigBuf.byteLength) });
      res.end(bigBuf);
      return;
    }
    if (req.url === '/big-chunked.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); // chunked, no Content-Length
      res.write(bigBuf.subarray(0, 60_000));
      res.end(bigBuf.subarray(60_000));
      return;
    }
    if (req.url === '/small.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end(smallBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;

  try {
    const client = new MoodleClient({ baseUrl });
    const makeScan = (noteBody: string): CourseScanResult => ({
      course: { id: 91, fullname: 'Cap Test', viewUrl: `${baseUrl}/course/view.php?id=91` },
      source: 'ajax',
      sections: [{ id: '1', number: 1, title: 'Week 1', pathParts: ['01 Week 1'], isSubsection: false, summaryHtml: '' }],
      items: [
        {
          key: 'course:91:big1',
          courseId: 91,
          courseName: 'Cap Test',
          sectionPath: ['01 Week 1'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Big Video (Header)',
          relativePath: '01 Week 1/BigHeader.bin',
          url: `${baseUrl}/big-header.bin`,
        },
        {
          key: 'course:91:big2',
          courseId: 91,
          courseName: 'Cap Test',
          sectionPath: ['01 Week 1'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Big Video (Chunked)',
          relativePath: '01 Week 1/BigChunked.bin',
          url: `${baseUrl}/big-chunked.bin`,
        },
        {
          key: 'course:91:small',
          courseId: 91,
          courseName: 'Cap Test',
          sectionPath: ['01 Week 1'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Small PDF',
          relativePath: '01 Week 1/Small.pdf',
          url: `${baseUrl}/small.pdf`,
        },
        {
          key: 'course:91:note',
          courseId: 91,
          courseName: 'Cap Test',
          sectionPath: ['01 Week 1'],
          moduleType: 'label',
          kind: 'markdown',
          title: 'Note',
          relativePath: '01 Week 1/Notes/Note.md',
          content: noteBody,
          contentHash: `h-${noteBody}`,
          sizeBytes: Buffer.byteLength(noteBody, 'utf8'),
        },
      ],
      warnings: [],
      scannedAt: new Date().toISOString(),
    });

    // Limit to 0.05 MiB (~52 KiB) -> both 150 KiB files skipped cleanly, small PDF + note saved as new.
    const r1 = await syncCourses(client, [makeScan('# Note v1\n')], { outDir: tmpDir, maxFileSizeMb: 0.05 });
    assert.equal(r1.failed, 0);
    assert.equal(r1.skippedLarge, 2);
    assert.equal(r1.downloaded, 2);
    assert.equal(r1.updated, 0);
    await fs.access(path.join(tmpDir, 'Cap Test', '01 Week 1', 'Small.pdf'));
    await assert.rejects(fs.access(path.join(tmpDir, 'Cap Test', '01 Week 1', 'BigHeader.bin')));
    await assert.rejects(fs.access(path.join(tmpDir, 'Cap Test', '01 Week 1', 'BigChunked.bin')));

    // Update note content -> tracks updated === 1 separately from new!
    let sawUpdatedProgress = false;
    const r2 = await syncCourses(client, [makeScan('# Note v2 updated\n')], {
      outDir: tmpDir,
      maxFileSizeMb: 0.05,
      onProgress: (ev) => {
        if ((ev.updatedCount ?? 0) >= 1) sawUpdatedProgress = true;
      },
    });
    assert.equal(r2.downloaded, 1);
    assert.equal(r2.updated, 1);
    assert.equal(sawUpdatedProgress, true);
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('server: POST /api/archive/cleanup runs offline and /api/naming/preview persists maxFileSizeMb', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-srv-cleanup-'));
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu', outDir: tmpDir });
  try {
    const courseDir = path.join(tmpDir, 'Demo Course', '01 Week 1');
    await fs.mkdir(courseDir, { recursive: true });
    await fs.writeFile(path.join(courseDir, 'Note.md'), '# My_Heading\n\n-   hello\u00A0world\n', 'utf8');

    const prefRes = await fetch(`${srv.url}/api/naming/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxFileSizeMb: 25, cleanup: { cleanMarkdownBody: true, cleanHeadingUnderscores: true } }),
    }).then((r) => r.json()) as { maxFileSizeMb: number };
    assert.equal(prefRes.maxFileSizeMb, 25);

    const cleanRes = await fetch(`${srv.url}/api/archive/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outDir: tmpDir }),
    }).then((r) => r.json()) as { markdownCleaned: number };
    assert.equal(cleanRes.markdownCleaned, 1);

    const cleaned = await fs.readFile(path.join(courseDir, 'Note.md'), 'utf8');
    assert.equal(cleaned, '# My Heading\n\n- hello world\n');

    // Populate optimization/config metadata + manifest + root index + .obsidian, then purge via API.
    await fs.writeFile(path.join(tmpDir, 'Demo Course', COURSE_AUDIT_FILENAME), '{}', 'utf8');
    await fs.writeFile(path.join(tmpDir, MANIFEST_FILENAME), '{"version":1,"entries":{}}', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'Moodle Archive Index.md'), '# Index\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, '.moodle-archiver-site-cache.json'), '{"https://moodle.example.edu":{}}', 'utf8');
    await fs.writeFile(path.join(tmpDir, REQUEST_HISTORY_FILENAME), '{"version":1,"windowDays":7,"buckets":{}}', 'utf8');
    await fs.mkdir(path.join(tmpDir, '.obsidian'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.obsidian', 'app.json'), '{}', 'utf8');

    const purgeRes = await fetch(`${srv.url}/api/archive/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outDir: tmpDir }),
    }).then((r) => r.json()) as {
      coursesRemoved: string[];
      removedManifest: boolean;
      removedRootIndex: boolean;
      preservedFiles: string[];
    };
    assert.deepEqual(purgeRes.coursesRemoved, ['Demo Course']);
    assert.equal(purgeRes.removedManifest, true);
    assert.equal(purgeRes.removedRootIndex, true);
    assert.equal(purgeRes.preservedFiles.includes('.moodle-archiver-site-cache.json'), true);
    assert.equal(purgeRes.preservedFiles.includes(REQUEST_HISTORY_FILENAME), true);
    assert.equal(purgeRes.preservedFiles.includes(SETTINGS_FILENAME), true);

    // Course folder, manifest & root index are gone; optimization metadata & .obsidian remain intact.
    await assert.rejects(fs.access(path.join(tmpDir, 'Demo Course')));
    await assert.rejects(fs.access(path.join(tmpDir, MANIFEST_FILENAME)));
    await assert.rejects(fs.access(path.join(tmpDir, 'Moodle Archive Index.md')));
    await fs.access(path.join(tmpDir, '.moodle-archiver-site-cache.json'));
    await fs.access(path.join(tmpDir, REQUEST_HISTORY_FILENAME));
    await fs.access(getSettingsPath(tmpDir));
    await fs.access(path.join(tmpDir, '.obsidian', 'app.json'));

    // Direct helper check on empty dir is safe & idempotent.
    const emptyPurge = await purgeArchivedCourses(tmpDir);
    assert.deepEqual(emptyPurge.coursesRemoved, []);
  } finally {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('dates: normalizeMoodleDate, formatMoodleDateShort, withMoodleSourceLink, and parseCourseDom handle Moodle date formats', () => {
  assert.equal(normalizeMoodleDate('2026-09-14T10:30:00+04:00'), '2026-09-14T06:30:00.000Z');
  assert.equal(normalizeMoodleDate('Mon, 14 Sep 2026 10:30:00 GMT'), '2026-09-14T10:30:00.000Z');
  assert.equal(normalizeMoodleDate('Last modified: Tuesday, 15 September 2026, 2:15 PM'), '2026-09-15T14:15:00.000Z');
  assert.equal(normalizeMoodleDate('Uploaded 14/09/26, 10:30'), '2026-09-14T10:30:00.000Z');
  assert.equal(normalizeMoodleDate('Never'), undefined);

  assert.equal(formatMoodleDateShort('2026-09-14T10:30:00.000Z'), '14 Sep 2026');
  assert.equal(formatMoodleDateShort('Uploaded 07/11/26, 09:00'), '7 Nov 2026');

  const mdWithDate = withMoodleSourceLink(
    '# Lecture Notes\n\nBody text\n',
    'https://moodle.example/mod/page/view.php?id=10',
    'Open Page on Moodle',
    '2026-09-15T14:15:00.000Z',
  );
  assert.match(mdWithDate, /\[Open Page on Moodle\]\(https:\/\/moodle\.example\/mod\/page\/view\.php\?id=10\) · \*Updated 15 Sep 2026\*/);

  const domHtml = `
    <li class="section" data-sectionid="1" data-section="1">
      <div class="course-section-header"><span class="sectionname">Week 1</span></div>
      <ul class="section">
        <li class="activity modtype_resource" data-id="101">
          <a class="aalink" href="/mod/resource/view.php?id=101"><span class="instancename">Slides</span></a>
          <span class="resourcelinkdetails">1.2 MB PDF document Uploaded 14/09/26, 10:30</span>
        </li>
      </ul>
    </li>
  `;
  const dom = parseCourseDom(domHtml, 'https://moodle.example');
  assert.equal(dom.modules.length, 1);
  assert.equal(dom.modules[0]!.moodleDate, '2026-09-14T10:30:00.000Z');
  assert.equal(dom.moduleDates.get('101'), '2026-09-14T10:30:00.000Z');
});

test('dates & re-sync: attaches Moodle dates to Markdown, Index files, and metadata with 0 extra downloads or GETs on re-sync', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-dates-resync-'));
  const hits: Record<string, number> = {};
  const pdfBytes = Buffer.from('%PDF-1.4\n%date-test-binary\n');

  const mock = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits[url] = (hits[url] ?? 0) + 1;

    if (url === '/course/view.php?id=77') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"dates123"};</script>
          <h1>Dates Course</h1>
          <li class="section" data-sectionid="10" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_resource" data-id="201">
                <a class="aalink" href="/mod/resource/view.php?id=201"><span class="instancename">Week 1 Deck</span></a>
                <span class="resourcelinkdetails">500 KB PDF document Uploaded 14/09/26, 10:30</span>
              </li>
              <li class="activity modtype_resource" data-id="202">
                <a class="aalink" href="/mod/resource/view.php?id=202"><span class="instancename">Header Dated File</span></a>
              </li>
              <li class="activity modtype_page" data-id="203">
                <a class="aalink" href="/mod/page/view.php?id=203"><span class="instancename">Reading Guide</span></a>
              </li>
              <li class="activity modtype_forum" data-id="204">
                <a class="aalink" href="/mod/forum/view.php?id=204"><span class="instancename">Announcements</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }

    if (url.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: true }]));
      return;
    }

    if (url === '/mod/resource/view.php?id=201') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="deck.pdf"',
      });
      res.end(pdfBytes);
      return;
    }

    if (url === '/mod/resource/view.php?id=202') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="handout.pdf"',
        'Last-Modified': 'Sun, 20 Sep 2026 08:00:00 GMT',
      });
      res.end(Buffer.from('%PDF-1.4\n%handout-bytes-unique\n'));
      return;
    }

    if (url === '/mod/page/view.php?id=203') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body><div id="region-main"><div role="main">
          <p>Read chapter 1 before class.</p>
          <div class="modified">Last modified: Tuesday, 15 September 2026, 2:15 PM</div>
        </div></div></body></html>
      `);
      return;
    }

    if (url === '/mod/forum/view.php?id=204') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body><div id="region-main">
          <table><tr><td><a href="/mod/forum/discuss.php?d=55">Welcome Post</a></td></tr></table>
        </div></body></html>
      `);
      return;
    }

    if (url === '/mod/forum/discuss.php?d=55') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body><div id="region-main">
          <article class="forum-post-container">
            <header>
              <a href="/user/view.php?id=2">Prof Ada</a>
              <time datetime="2026-09-18T11:00:00Z">Friday, 18 September 2026, 11:00 AM</time>
            </header>
            <div class="post-content-container"><p>Welcome to the course!</p></div>
          </article>
        </div></body></html>
      `);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const client = new MoodleClient({ baseUrl });
    const course = { id: 77, fullname: 'Dates Course', viewUrl: `${baseUrl}/course/view.php?id=77` };

    // First sync: downloads binary files & generates Markdown with Moodle dates.
    const scan1 = await scanCourse(client, course, { expandActivities: true, outDir: tmpDir, skipKnownModules: true });
    const res1 = await syncCourses(client, [scan1], { outDir: tmpDir });
    assert.equal(res1.failed, 0);
    assert.equal(res1.downloaded, 4);

    // Check Markdown files contain Moodle dates.
    const pageMd = await fs.readFile(path.join(tmpDir, 'Dates Course', '01 Week 1', 'Reading Guide.md'), 'utf8');
    assert.match(pageMd, /\[Open Page on Moodle\]\([^)]+\) · \*Updated 15 Sep 2026\*/);

    const forumMd = await fs.readFile(
      path.join(tmpDir, 'Dates Course', '01 Week 1', '04 Announcements', 'Welcome Post.md'),
      'utf8',
    );
    assert.match(forumMd, /\[Open Discussion on Moodle\]\([^)]+\) · \*Updated 18 Sep 2026\*/);
    assert.match(forumMd, /\*By Prof Ada · 18 Sep 2026\*/);

    // Check Section Index attaches Moodle dates for both binary & Markdown files.
    const secIdx = await fs.readFile(path.join(tmpDir, 'Dates Course', '01 Week 1', '01 Week 1 Index.md'), 'utf8');
    assert.match(secIdx, /\[Week 1 Deck\]\([^)]+\) · \*14 Sep 2026\*/);
    assert.match(secIdx, /\[Header Dated File\]\([^)]+\) · \*20 Sep 2026\*/);
    assert.match(secIdx, /\[Reading Guide\]\([^)]+\) · \*15 Sep 2026\*/);
    assert.match(secIdx, /\[Announcements — Welcome Post\]\([^)]+\) · \*18 Sep 2026\*/);

    // Check manifest & _audit.json store moodleDate & fileSha1.
    const manifest1 = await loadManifest(tmpDir, baseUrl);
    assert.equal(manifest1.entries['course:77:resource:201']?.moodleDate, '2026-09-14T10:30:00.000Z');
    assert.equal(manifest1.entries['course:77:resource:202']?.moodleDate, '2026-09-20T08:00:00.000Z');
    assert.equal(manifest1.entries['course:77:page:203:md']?.moodleDate, '2026-09-15T14:15:00.000Z');
    assert.ok(manifest1.entries['course:77:resource:201']?.fileSha1);

    const audit1 = await loadCourseAudit(tmpDir, 'Dates Course');
    assert.equal(audit1?.items['course:77:resource:202']?.moodleDate, '2026-09-20T08:00:00.000Z');
    assert.ok(audit1?.items['course:77:resource:202']?.fileSha1);

    // Re-sync with skipKnownModules: must NOT re-download any files or re-fetch static page/resources!
    const hitsBeforeResync = { ...hits };
    const scan2 = await scanCourse(client, course, { expandActivities: true, outDir: tmpDir, skipKnownModules: true });
    const res2 = await syncCourses(client, [scan2], { outDir: tmpDir });
    assert.equal(res2.downloaded, 0);
    assert.equal(res2.updated, 0);
    assert.equal(res2.skipped, 4);
    assert.equal(hits['/mod/resource/view.php?id=201'], hitsBeforeResync['/mod/resource/view.php?id=201']);
    assert.equal(hits['/mod/resource/view.php?id=202'], hitsBeforeResync['/mod/resource/view.php?id=202']);
    assert.equal(hits['/mod/page/view.php?id=203'], hitsBeforeResync['/mod/page/view.php?id=203']);

    // Dates and fileSha1 remain preserved after re-sync.
    const secIdx2 = await fs.readFile(path.join(tmpDir, 'Dates Course', '01 Week 1', '01 Week 1 Index.md'), 'utf8');
    assert.match(secIdx2, /\[Header Dated File\]\([^)]+\) · \*20 Sep 2026\*/);
    assert.match(secIdx2, /\[Reading Guide\]\([^)]+\) · \*15 Sep 2026\*/);
    const audit2 = await loadCourseAudit(tmpDir, 'Dates Course');
    assert.ok(audit2?.items['course:77:resource:202']?.fileSha1);
    assert.equal(audit2?.items['course:77:resource:202']?.moodleDate, '2026-09-20T08:00:00.000Z');
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('dedupe & request optimization: skipKnownModules honors deduplicated folders, same-URL reuses local copy, and _audit.json records duplicates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-dedupe-opt-'));
  const hits: Record<string, number> = {};
  const sharedPdf = Buffer.from('%PDF-1.4\n%identical-slides-content-for-dedupe\n');

  const mock = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits[url] = (hits[url] ?? 0) + 1;

    if (url === '/course/view.php?id=88') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"dedupe88"};</script>
          <h1>Dedupe Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_folder" data-id="301">
                <a class="aalink" href="/mod/folder/view.php?id=301"><span class="instancename">Week 1 Folder</span></a>
              </li>
            </ul>
          </li>
          <li class="section" data-sectionid="2" data-section="2">
            <div class="course-section-header"><span class="sectionname">Week 2</span></div>
            <ul class="section">
              <li class="activity modtype_folder" data-id="302">
                <a class="aalink" href="/mod/folder/view.php?id=302"><span class="instancename">Week 2 Folder</span></a>
              </li>
              <li class="activity modtype_resource" data-id="303">
                <a class="aalink" href="/mod/resource/view.php?id=303"><span class="instancename">Same URL Copy</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }

    if (url.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: true }]));
      return;
    }

    if (url === '/mod/folder/view.php?id=301') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body><div id="region-main"><div class="foldertree">
          <a href="/pluginfile.php/10/mod_folder/content/0/Deck.pdf">Deck.pdf</a>
        </div></div></body></html>
      `);
      return;
    }

    if (url === '/mod/folder/view.php?id=302') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body><div id="region-main"><div class="foldertree">
          <a href="/pluginfile.php/11/mod_folder/content/0/Deck.pdf">Deck.pdf</a>
        </div></div></body></html>
      `);
      return;
    }

    if (url.startsWith('/pluginfile.php/10/mod_folder/content/0/Deck.pdf') || url.startsWith('/pluginfile.php/11/mod_folder/content/0/Deck.pdf') || url === '/mod/resource/view.php?id=303') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="Deck.pdf"',
        'Last-Modified': 'Mon, 14 Sep 2026 10:30:00 GMT',
      });
      res.end(sharedPdf);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const client = new MoodleClient({ baseUrl });
    const course = { id: 88, fullname: 'Dedupe Course', viewUrl: `${baseUrl}/course/view.php?id=88` };

    // Sync 1 with dedupeFiles ON: Week 2 folder copy & resource copy deduplicate onto Week 1.
    const scan1 = await scanCourse(client, course, {
      expandActivities: true,
      outDir: tmpDir,
      skipKnownModules: true,
      cleanup: { dedupeFiles: true },
    });
    const res1 = await syncCourses(client, [scan1], { outDir: tmpDir, cleanup: { dedupeFiles: true } });
    assert.equal(res1.failed, 0);
    assert.equal(res1.deduplicated, 2);

    // _audit.json records the deduplicated group + SHA-1.
    const audit1 = await loadCourseAudit(tmpDir, 'Dedupe Course');
    assert.ok(audit1?.duplicates && audit1.duplicates.length === 1);
    assert.equal(audit1!.duplicates![0]!.kept, 'Dedupe Course/01 Week 1/01 Week 1 Folder/Deck.pdf');
    assert.equal(audit1!.duplicates![0]!.duplicates.length, 2);
    assert.ok(audit1!.duplicates![0]!.sha1);
    assert.equal(audit1!.duplicates![0]!.action, 'deduplicated');

    // Week 2 Index links to canonical file and preserves both date & linked badge.
    const w2Idx = await fs.readFile(path.join(tmpDir, 'Dedupe Course', '02 Week 2', '02 Week 2 Index.md'), 'utf8');
    assert.match(w2Idx, /· \*14 Sep 2026\* \*\(linked to 01 Week 1\)\*/);

    // Sync 2 with skipKnownModules + dedupeFiles ON: Week 2 folder must NOT be re-fetched even though its duplicate PDF was deleted!
    const hitsBefore = { ...hits };
    const scan2 = await scanCourse(client, course, {
      expandActivities: true,
      outDir: tmpDir,
      skipKnownModules: true,
      cleanup: { dedupeFiles: true },
    });
    const res2 = await syncCourses(client, [scan2], { outDir: tmpDir, cleanup: { dedupeFiles: true } });
    assert.equal(res2.downloaded, 0);
    assert.equal(res2.skipped, 3);
    assert.equal(hits['/mod/folder/view.php?id=301'], hitsBefore['/mod/folder/view.php?id=301']);
    assert.equal(hits['/mod/folder/view.php?id=302'], hitsBefore['/mod/folder/view.php?id=302']);
    assert.equal(hits['/mod/resource/view.php?id=303'], hitsBefore['/mod/resource/view.php?id=303']);

    // Same-URL optimization test: a new item with the exact same URL as Week 1 Deck.pdf links locally with 0 GETs.
    const extraScan: CourseScanResult = {
      ...scan2,
      items: [
        ...scan2.items,
        {
          key: 'course:88:embed:sameurl',
          courseId: 88,
          courseName: 'Dedupe Course',
          sectionPath: ['02 Week 2'],
          moduleType: 'resource',
          kind: 'file',
          title: 'Embedded Same URL',
          relativePath: '02 Week 2/Embedded/Deck.pdf',
          url: `${baseUrl}/pluginfile.php/10/mod_folder/content/0/Deck.pdf?forcedownload=1`,
        },
      ],
    };
    const pluginHitsBefore = hits['/pluginfile.php/10/mod_folder/content/0/Deck.pdf?forcedownload=1'] ?? 0;
    const res3 = await syncCourses(client, [extraScan], { outDir: tmpDir, cleanup: { dedupeFiles: true } });
    assert.equal(res3.downloaded, 0);
    assert.equal(
      hits['/pluginfile.php/10/mod_folder/content/0/Deck.pdf?forcedownload=1'] ?? 0,
      pluginHitsBefore,
    );
    const audit3 = await loadCourseAudit(tmpDir, 'Dedupe Course');
    assert.equal(audit3?.items['course:88:embed:sameurl']?.duplicateOf, 'Dedupe Course/01 Week 1/01 Week 1 Folder/Deck.pdf');
    assert.equal(audit3?.duplicates?.[0]?.duplicates.includes('Dedupe Course/02 Week 2/Embedded/Deck.pdf'), true);

    // Offline cleanup preserves ` · *14 Sep 2026*` when rewriting duplicate index badges.
    const offlineDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-offline-date-badge-'));
    try {
      await fs.mkdir(path.join(offlineDir, 'Course A', '01 Week 1'), { recursive: true });
      await fs.mkdir(path.join(offlineDir, 'Course A', '02 Week 2'), { recursive: true });
      await fs.writeFile(path.join(offlineDir, 'Course A', '01 Week 1', 'Slides.pdf'), sharedPdf);
      await fs.writeFile(path.join(offlineDir, 'Course A', '02 Week 2', 'Slides.pdf'), sharedPdf);
      await fs.writeFile(
        path.join(offlineDir, 'Course A', '02 Week 2', '02 Week 2 Index.md'),
        '# Week 2\n\n- [Slides](Slides.pdf) · *14 Sep 2026*\n',
        'utf8',
      );
      await cleanExistingArchive(offlineDir, { cleanup: { dedupeFiles: true } });
      const rewritten = await fs.readFile(path.join(offlineDir, 'Course A', '02 Week 2', '02 Week 2 Index.md'), 'utf8');
      assert.match(rewritten, /\[Slides\]\(\.\.\/01%20Week%201\/Slides\.pdf\) · \*14 Sep 2026\* \*\(linked to 01 Week 1\)\*/);

      // Verify ZIP streaming under heavy backpressure leaks 0 error/drain/close listeners.
      let maxErrorListeners = 0;
      const slowOut = new Writable({
        highWaterMark: 16,
        write(_chunk, _enc, cb) {
          maxErrorListeners = Math.max(maxErrorListeners, slowOut.listenerCount('error'));
          setImmediate(cb);
        },
      });
      await streamCleanZipArchive(slowOut, { outDir: offlineDir });
      assert.ok(maxErrorListeners <= 1, `Expected <= 1 error listener during backpressure, got ${maxErrorListeners}`);
      assert.equal(slowOut.listenerCount('error'), 0);
      assert.equal(slowOut.listenerCount('drain'), 0);
      assert.equal(slowOut.listenerCount('close'), 0);
    } finally {
      await fs.rm(offlineDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('naming verbosity: full -> balanced -> compact (WXX - ) -> minimal shortens paths cleanly while protecting code/data & long paths', () => {
  assert.equal(shortenWeekLabel('Week 1'), 'W01');
  assert.equal(shortenWeekLabel('Week 01 Introduction to AI'), 'W01 - Introduction to AI');
  assert.equal(shortenWeekLabel('Week 5: Deep Learning'), 'W05 - Deep Learning');
  assert.equal(shortenWeekLabel('Week 01What is AI'), 'W01 - What is AI');
  // Multi-week combined sections ("Week X & Week X+n", "Weeks X, Y & Z", "Week X-Y") & custom separator
  assert.equal(shortenWeekLabel('Week 3 & Week 4'), 'W03 & W04');
  assert.equal(shortenWeekLabel('Week 3 & Week 6 - Neural Networks'), 'W03 & W06 - Neural Networks');
  assert.equal(shortenWeekLabel('Weeks 3, 4 & 5 Deep Learning', '_'), 'W03, W04 & W05_Deep Learning');
  assert.equal(shortenWeekLabel('Week 3-6: Lab Exercises'), 'W03-W06 - Lab Exercises');

  // Inside a combined "Week 3 & Week 4" section, keep "Week 3" on child files so week distinction isn't lost!
  const multiWeekChild = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI4C',
      sectionTitle: 'Week 3 & Week 4',
      siteTitle: 'Week 3 - Lecture Slides',
      ext: '.pdf',
    },
    { verbosity: 'balanced' },
  );
  assert.equal(multiWeekChild, 'Week 3 - Lecture Slides.pdf');

  const baseCtx = {
    courseName: 'Introduction to Artificial Intelligence for Creative Computing',
    courseShortName: 'AI4C',
    sectionTitle: 'Week 01 Introduction to Neural Networks',
    orderIndex: 1,
    siteTitle: 'AI4C - Week 01 - Lecture 1 Presentation Slides',
    ext: '.pdf',
  };

  const fullName = formatLayeredFileName(baseCtx, { verbosity: 'full' });
  const balancedName = formatLayeredFileName(baseCtx, { verbosity: 'balanced' });
  const compactName = formatLayeredFileName(baseCtx, { verbosity: 'compact' });
  const minimalName = formatLayeredFileName(baseCtx, { verbosity: 'minimal' });

  assert.equal(fullName, 'AI4C - Week 01 - Lecture 1 Presentation Slides.pdf');
  assert.equal(balancedName, 'Lecture 1 Presentation Slides.pdf');
  assert.equal(compactName, 'Lec 1 Slides Slides.pdf'.replace('Slides Slides', 'Slides Slides'));
  assert.ok(compactName.length < balancedName.length);
  assert.ok(minimalName.length <= 40);

  // Code/data extensions must remain completely untouched even at minimal verbosity.
  const codeName = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI4C',
      sectionTitle: 'Week 01',
      siteTitle: 'AI4C_Week_01_Introduction_to_Neural_Networks_Notebook',
      ext: '.ipynb',
    },
    { verbosity: 'minimal' },
  );
  assert.equal(codeName, 'AI4C_Week_01_Introduction_to_Neural_Networks_Notebook.ipynb');

  // Folder & course folder shortening across levels.
  assert.equal(
    resolveCourseFolderName('Introduction to Artificial Intelligence', 'AI4C', { verbosity: 'full' }),
    'Introduction to Artificial Intelligence',
  );
  assert.equal(
    resolveCourseFolderName('Introduction to Artificial Intelligence', 'AI4C', { verbosity: 'compact' }),
    'AI4C',
  );
  const compactSecDefault = formatFolderSegment('Week 01 Introduction to Neural Networks', 1, {
    fileNameSource: 'site',
    verbosity: 'compact',
    indexFolders: true,
    indexFiles: false,
    indexPadWidth: 2,
    prefixWithCourse: false,
    courseLabelMode: 'fullname',
    customCourseLabel: '',
    separator: ' - ',
    customTemplate: '',
    cleanHumanNoise: false,
    shortenWeekLabels: false,
  });
  // Week shortening is OFF by default even under compact verbosity.
  assert.equal(compactSecDefault, '01 Week 01 Intro to Neural Networks');
  const compactSecShortWeeks = formatFolderSegment('Week 01 Introduction to Neural Networks', 1, {
    fileNameSource: 'site',
    verbosity: 'compact',
    indexFolders: true,
    indexFiles: false,
    indexPadWidth: 2,
    prefixWithCourse: false,
    courseLabelMode: 'fullname',
    customCourseLabel: '',
    separator: ' - ',
    customTemplate: '',
    cleanHumanNoise: false,
    shortenWeekLabels: true,
  });
  assert.equal(compactSecShortWeeks, '01 W01 - Intro to Neural Networks');
  assert.ok(indexFileName(compactSecShortWeeks, 'minimal').length <= 24 + ' Index.md'.length);

  // Windows long-path prefix helpers normalize cleanly for isPathInside checks.
  const sampleBase = path.resolve(os.tmpdir(), 'moodle-long-path-check');
  const prefixed = toLongFsPath(path.join(sampleBase, 'sub', 'file.pdf'));
  assert.equal(isPathInside(sampleBase, prefixed), true);
  assert.equal(stripLongPathPrefix('\\\\?\\C:\\Users\\test\\file.pdf'), 'C:\\Users\\test\\file.pdf');
});

test('offline reformat: switches full -> compact -> minimal -> full with 0 HTTP requests using _audit.json metadata', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-reformat-levels-'));
  const hits: Record<string, number> = {};
  const pdfBytes = Buffer.from('%PDF-1.4\n%reformat-test-pdf\n');

  const mock = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits[url] = (hits[url] ?? 0) + 1;
    if (url === '/course/view.php?id=99') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"ref99"};</script>
          <h1>Introduction to Artificial Intelligence</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 01 Introduction to Neural Networks</span></div>
            <ul class="section">
              <li class="activity modtype_resource" data-id="501">
                <a class="aalink" href="/mod/resource/view.php?id=501"><span class="instancename">AI4C - Week 01 - Lecture 1 Presentation</span></a>
                <span class="resourcelinkdetails">1 MB PDF Uploaded 14/09/26, 10:30</span>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (url.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: true }]));
      return;
    }
    if (url === '/mod/resource/view.php?id=501') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="slides.pdf"',
      });
      res.end(pdfBytes);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  try {
    const client = new MoodleClient({ baseUrl });
    const course = {
      id: 99,
      fullname: 'Introduction to Artificial Intelligence',
      shortname: 'AI4C',
      viewUrl: `${baseUrl}/course/view.php?id=99`,
    };

    // Initial sync at 'full' verbosity.
    const scan1 = await scanCourse(client, course, { expandActivities: true, naming: { verbosity: 'full' } });
    const sync1 = await syncCourses(client, [scan1], { outDir: tmpDir, naming: { verbosity: 'full' } });
    assert.equal(sync1.downloaded, 1);
    await fs.access(
      path.join(
        tmpDir,
        'Introduction to Artificial Intelligence',
        '01 Week 01 Introduction to Neural Networks',
        'AI4C - Week 01 - Lecture 1 Presentation.pdf',
      ),
    );

    // Offline reformat: full -> compact + shortenWeekLabels (0 Moodle requests!).
    const hitsBeforeOffline = { ...hits };
    const compactRes = await cleanExistingArchive(tmpDir, { naming: { verbosity: 'compact', shortenWeekLabels: true } });
    assert.ok(compactRes.renamed >= 2);
    await fs.access(path.join(tmpDir, 'AI4C', '01 W01 - Intro to Neural Networks', 'Lec 1 Slides.pdf'));
    const compactIdx = await fs.readFile(
      path.join(tmpDir, 'AI4C', '01 W01 - Intro to Neural Networks', '01 W01 - Intro to Neural Index.md'),
      'utf8',
    );
    assert.match(compactIdx, /\[AI4C - Week 01 - Lecture 1 Presentation\]\(Lec%201%20Slides\.pdf\) · \*14 Sep 2026\*/);

    // Offline reformat: compact -> full (lossless restoration using _audit.json metadata, 0 requests!).
    const fullRes = await cleanExistingArchive(tmpDir, { naming: { verbosity: 'full', shortenWeekLabels: false } });
    assert.ok(fullRes.renamed >= 2);
    await fs.access(
      path.join(
        tmpDir,
        'Introduction to Artificial Intelligence',
        '01 Week 01 Introduction to Neural Networks',
        'AI4C - Week 01 - Lecture 1 Presentation.pdf',
      ),
    );
    assert.deepEqual(hits, hitsBeforeOffline);

    // Follow-up sync at 'compact' upgrades in-place with 0 extra binary downloads.
    const resHitsBefore = hits['/mod/resource/view.php?id=501'];
    const scanCompact = await scanCourse(client, course, { expandActivities: true, naming: { verbosity: 'compact' } });
    const syncCompact = await syncCourses(client, [scanCompact], { outDir: tmpDir, naming: { verbosity: 'compact' } });
    assert.equal(syncCompact.downloaded, 0);
    assert.equal(syncCompact.migrated, 1);
    assert.equal(hits['/mod/resource/view.php?id=501'], resHitsBefore);
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('custom templates: supports {week}/{week no.}/{file}/{date}, collapses empty tokens cleanly, and updates live preview', () => {
  assert.equal(extractWeekNumber('Week 1 Introduction to AI'), '01');
  assert.equal(extractWeekNumber('W05 - Deep Learning'), '05');
  assert.equal(extractWeekNumber('Week 3 & Week 4'), '03-04');
  assert.equal(extractWeekNumber('Weeks 3, 4 & 6'), '03-06');
  assert.equal(extractWeekNumber('General'), '');

  assert.equal(validateCustomTemplate('{course} - {file}').length, 0);
  assert.equal(validateCustomTemplate('{course} - {flie}').length, 2);

  const weekFile = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 5 Deep Learning',
      orderIndex: 2,
      siteTitle: 'Lecture Slides',
      ext: '.pdf',
      moodleDate: '2026-09-14T10:30:00.000Z',
    },
    { courseLabelMode: 'shortname', customTemplate: '{Course} - W{Week No.} - {File}' },
  );
  assert.equal(weekFile, 'AI101 - W05 - Lecture Slides.pdf');

  // Empty {week} in "General" collapses "W{week} - " cleanly with zero orphaned "W - ".
  const generalFile = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'General',
      orderIndex: 1,
      siteTitle: 'Course Syllabus',
      ext: '.pdf',
      moodleDate: '2026-09-01T08:00:00.000Z',
    },
    { courseLabelMode: 'shortname', customTemplate: '{Course} - W{Week No.} - {File}' },
  );
  assert.equal(generalFile, 'AI101 - Course Syllabus.pdf');

  const datedFile = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 1',
      siteTitle: 'Reading Guide',
      ext: '.pdf',
      moodleDate: '2026-09-14T10:30:00.000Z',
    },
    { customTemplate: '{date} - {file}' },
  );
  assert.equal(datedFile, '2026-09-14 - Reading Guide.pdf');

  // {index} resolves cleanly in customTemplate even when legacy indexFiles is false.
  const indexedTemplateFile = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      courseShortName: 'AI101',
      sectionTitle: 'Week 1',
      orderIndex: 3,
      siteTitle: 'Lecture Slides',
      ext: '.pdf',
    },
    { indexFiles: false, customTemplate: '{index} {file}' },
  );
  assert.equal(indexedTemplateFile, '03 Lecture Slides.pdf');

  const preview = buildNamingPreview({
    courseLabelMode: 'shortname',
    customTemplate: '{course} - W{week} - {file}',
  });
  assert.equal(preview.length, 4);
  assert.match(preview[0]!.path, /AI101 - W01 - Lecture 1 Slides\.pdf$/);
  assert.match(preview[3]!.path, /AI101 - Course Syllabus\.pdf$/);
});

test('profiles & auto-migration: migrates legacy flat courses/ into site folder (0 requests) and blocks cross-origin sync', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-multi-mig-'));
  const coursesDir = path.join(tmpRoot, 'courses');
  try {
    // Set up a legacy flat courses/ directory (courses directly at root + manifest + index + .obsidian + settings).
    await fs.mkdir(path.join(coursesDir, 'AI Systems', '01 Week 1'), { recursive: true });
    await fs.mkdir(path.join(coursesDir, '.obsidian'), { recursive: true });
    await fs.writeFile(path.join(coursesDir, '.obsidian', 'app.json'), '{"strictLineBreaks":false}', 'utf8');
    await fs.writeFile(path.join(coursesDir, 'AI Systems', '01 Week 1', 'Slides.pdf'), '%PDF-1.4\n%flat\n');
    await fs.writeFile(
      path.join(coursesDir, 'AI Systems', COURSE_AUDIT_FILENAME),
      JSON.stringify({
        version: 1,
        baseUrl: 'https://moodle-a.example.edu',
        courseId: 10,
        courseName: 'AI Systems',
        courseFolder: 'AI Systems',
        source: 'dom',
        updatedAt: new Date().toISOString(),
        naming: {},
        counts: { total: 1, downloaded: 1, skipped: 0, failed: 0 },
        items: {},
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(coursesDir, MANIFEST_FILENAME),
      JSON.stringify({
        version: 1,
        baseUrl: 'https://moodle-a.example.edu',
        updatedAt: new Date().toISOString(),
        entries: {
          'course:10:resource:1': {
            key: 'course:10:resource:1',
            courseId: 10,
            relativePath: 'AI Systems/01 Week 1/Slides.pdf',
            savedPath: path.join(coursesDir, 'AI Systems', '01 Week 1', 'Slides.pdf'),
            sizeBytes: 15,
            downloadedAt: new Date().toISOString(),
          },
        },
      }),
      'utf8',
    );
    await fs.writeFile(path.join(coursesDir, 'Moodle Archive Index.md'), '# Moodle Archive Index\n', 'utf8');
    await savePreferences(coursesDir, { cleanup: { dedupeFiles: true }, naming: { verbosity: 'compact' } });

    const flatBefore = await detectFlatArchive(coursesDir);
    assert.equal(flatBefore.isFlat, true);
    assert.equal(flatBefore.baseUrl, 'https://moodle-a.example.edu');
    assert.deepEqual(flatBefore.courseFolders, ['AI Systems']);
    assert.equal(flatBefore.hasObsidian, true);

    // Cross-origin safety guard: syncing a different Moodle into coursesDir must fail closed!
    const otherClient = new MoodleClient({ baseUrl: 'https://moodle-b.example.edu' });
    await assert.rejects(
      syncCourses(
        otherClient,
        [
          {
            course: { id: 10, fullname: 'Other Course', viewUrl: 'https://moodle-b.example.edu/course/view.php?id=10' },
            source: 'dom',
            sections: [],
            items: [],
            warnings: [],
            scannedAt: new Date().toISOString(),
          },
        ],
        { outDir: coursesDir },
      ),
      /already belongs to a different Moodle site/i,
    );

    // Run offline auto-migration into courses/moodle-a-example-edu/.
    const mig = await migrateFlatCoursesToSiteFolder(coursesDir, {
      rootSettingsDir: tmpRoot,
      profilesRootDir: tmpRoot,
    });
    assert.equal(mig.migrated, true);
    assert.equal(mig.siteSlug, 'moodle-a-example-edu');
    assert.equal(mig.promotedSharedSettings, true);
    assert.ok(mig.profile);

    // Verify files, .obsidian, updated manifest savedPath, shared settings, and clean courses/ root.
    await fs.access(path.join(mig.targetOutDir, 'AI Systems', '01 Week 1', 'Slides.pdf'));
    await fs.access(path.join(mig.targetOutDir, '.obsidian', 'app.json'));
    await fs.access(path.join(mig.targetOutDir, 'Moodle Archive Index.md'));
    await assert.rejects(fs.access(path.join(coursesDir, 'AI Systems')));
    const migratedManifest = await loadManifest(mig.targetOutDir, 'https://moodle-a.example.edu');
    assert.equal(
      migratedManifest.entries['course:10:resource:1']?.savedPath,
      path.resolve(mig.targetOutDir, 'AI Systems', '01 Week 1', 'Slides.pdf'),
    );
    const sharedPrefs = await loadSavedPreferences(tmpRoot);
    assert.equal(sharedPrefs?.cleanup.dedupeFiles, true);
    assert.equal(sharedPrefs?.naming.verbosity, 'compact');

    const flatAfter = await detectFlatArchive(coursesDir);
    assert.equal(flatAfter.isFlat, false);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('server profiles: auto-migrates flat archive on adding second site, isolates vaults, and shares toolset defaults', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-srv-profiles-'));
  const coursesDir = path.join(tmpRoot, 'courses');
  await fs.mkdir(path.join(coursesDir, 'Course One'), { recursive: true });
  await fs.writeFile(
    path.join(coursesDir, MANIFEST_FILENAME),
    JSON.stringify({ version: 1, baseUrl: 'https://site-a.example.edu', updatedAt: new Date().toISOString(), entries: {} }),
    'utf8',
  );
  await fs.writeFile(path.join(coursesDir, 'Moodle Archive Index.md'), '# Site A\n', 'utf8');

  const srv = await startGuiServer({
    port: 0,
    defaultUrl: 'https://site-a.example.edu',
    outDir: coursesDir,
    profilesRootDir: tmpRoot,
  });
  try {
    const status0 = (await fetch(`${srv.url}/api/status`).then((r) => r.json())) as {
      flatArchive: { isFlat: boolean };
      profiles: Array<{ id: string }>;
    };
    assert.equal(status0.flatArchive.isFlat, true);
    assert.equal(status0.profiles.length, 0);

    // Adding Site B auto-migrates Site A's flat courses/ into courses/site-a-example-edu/ and registers both!
    const saveRes = (await fetch(`${srv.url}/api/profiles/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Site B',
        baseUrl: 'https://site-b.example.edu',
        useSharedSettings: true,
      }),
    }).then((r) => r.json())) as {
      profiles: Array<{ id: string; baseUrl: string; outDir: string }>;
      activeProfileId: string;
      migration: { migrated: boolean; siteSlug: string } | null;
    };
    assert.equal(saveRes.migration?.migrated, true);
    assert.equal(saveRes.migration?.siteSlug, 'site-a-example-edu');
    assert.equal(saveRes.profiles.length, 2);
    assert.equal(saveRes.activeProfileId, 'site-b');
    await fs.access(path.join(coursesDir, 'site-a-example-edu', 'Moodle Archive Index.md'));

    // Update shared toolset setting while on Site B, then switch to Site A -> Site A inherits it!
    await fetch(`${srv.url}/api/naming/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ naming: { verbosity: 'compact' }, cleanup: { dedupeFiles: true } }),
    });

    const selectRes = (await fetch(`${srv.url}/api/profiles/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'site-a-example-edu' }),
    }).then((r) => r.json())) as { baseUrl: string; outDir: string };
    assert.equal(selectRes.baseUrl, 'https://site-a.example.edu');
    assert.equal(selectRes.outDir, path.join(coursesDir, 'site-a-example-edu'));

    const statusA = (await fetch(`${srv.url}/api/status`).then((r) => r.json())) as {
      naming: { verbosity: string };
      cleanup: { dedupeFiles: boolean };
      authenticated: boolean;
    };
    assert.equal(statusA.naming.verbosity, 'compact');
    assert.equal(statusA.cleanup.dedupeFiles, true);
    assert.equal(statusA.authenticated, false);

    // Deleting a profile removes it from registry without touching files on disk.
    await fetch(`${srv.url}/api/profiles/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'site-b' }),
    });
    const regAfter = await loadProfilesRegistry(tmpRoot);
    assert.equal(regAfter.profiles.length, 1);
    assert.equal(regAfter.profiles[0]!.id, 'site-a-example-edu');
  } finally {
    await srv.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('schema builder & course aliases: supports folderTemplate, {orig}, {course_short}, :short/:N modifiers, and NVidia/acronym protection', async () => {
  // Proper nouns & acronyms stay intact when auto-shortening course names.
  assert.equal(
    suggestShortCourseAlias('2026-27 BSc (Hons) NVidia CUDA Deep Learning Workshop (Term 1)', '2026-27_COMP_3042_001_SEM1'),
    'NVidia CUDA Deep Learning',
  );
  assert.equal(
    suggestShortCourseAlias('Introduction to PyTorch & AI Systems (Semester 2)'),
    'Intro PyTorch & AI Systems',
  );
  assert.equal(suggestShortCourseAlias('Artificial Intelligence', 'AI101'), 'AI101');

  // Per-course custom alias overrides course folder & {course_short} cleanly.
  const namingWithAlias = {
    folderTemplate: '{course_short}/{index:3} {section:short}',
    customTemplate: '{course_short} - {index:3} {orig}',
    courseAliases: { '42': 'NVidia DL' },
  };
  assert.equal(
    resolveCourseFolderName(
      '2026-27 NVidia Deep Learning Workshop',
      '2026-27_NV_9001',
      namingWithAlias,
      undefined,
      'course-42',
      42,
    ),
    'NVidia DL',
  );
  const secFolder = formatFolderSegment('Week 01 Introduction to CUDA', 1, {
    fileNameSource: 'site',
    verbosity: 'full',
    indexFolders: true,
    indexFiles: false,
    indexPadWidth: 2,
    prefixWithCourse: false,
    courseLabelMode: 'fullname',
    customCourseLabel: '',
    separator: ' - ',
    customTemplate: '',
    folderTemplate: '{course_short}/{index:3} {section:short}',
    courseAliases: { '42': 'NVidia DL' },
    cleanHumanNoise: false,
    shortenWeekLabels: false,
  });
  assert.equal(secFolder, '001 Week 01 Intro to CUDA');

  const fileWithOrig = formatLayeredFileName(
    {
      courseId: 42,
      courseName: '2026-27 NVidia Deep Learning Workshop',
      courseShortName: '2026-27_NV_9001',
      sectionTitle: 'Week 01',
      orderIndex: 2,
      siteTitle: 'Lecture 1 Slides',
      originalFilename: 'NVidia_CUDA_intro.pdf',
    },
    namingWithAlias,
  );
  assert.equal(fileWithOrig, 'NVidia DL - 002 NVidia_CUDA_intro.pdf');

  // Inline max-length modifier (:24) & template validation accept new tokens cleanly.
  assert.equal(validateCustomTemplate('{course_short} - {index:3} {orig}').length, 0);
  assert.equal(validateCustomTemplate('{date} - {file:24}').length, 0);
  const capped = formatLayeredFileName(
    {
      courseName: 'Intro to AI',
      siteTitle: 'NVidia Deep Learning Architecture Overview Slides',
      ext: '.pdf',
    },
    { customTemplate: '{file:24}' },
  );
  assert.equal(capped, 'NVidia Deep Learning.pdf');

  // GUI endpoint /api/naming/shorten-course returns deterministic offline suggestion.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-srv-shorten-'));
  const srv = await startGuiServer({ port: 0, defaultUrl: 'https://moodle.example.edu', outDir: tmpDir });
  try {
    const res = (await fetch(`${srv.url}/api/naming/shorten-course`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullname: '2026-27 NVidia PyTorch Assignment Lab (Term 1)' }),
    }).then((r) => r.json())) as { suggested: string };
    assert.equal(res.suggested, 'NVidia PyTorch Assign Lab');
  } finally {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('curveball fixes: deduplicates nested Moodle 4.5 forumpost, strips page .modified footer, collapses duplicate folder, and fixes Word-pasted code & bullets', async () => {
  // 1. Word-pasted fake bullets, loose numbered lists, and double-spaced unfenced HTML/JSON code blocks.
  const messyWordMd = [
    '# Handout',
    '',
    '·         First bullet',
    '',
    '·         Second bullet',
    '',
    '1.     Step one',
    '',
    '2.     Step two',
    '',
    '<!DOCTYPE html>',
    '',
    '<html>',
    '',
    '<body>',
    '',
    '    <h1>Hello</h1>',
    '',
    '</body>',
    '',
    '</html>',
  ].join('\n');
  const cleaned = cleanMarkdownBodyText(messyWordMd);
  assert.match(cleaned, /- First bullet\n- Second bullet/);
  assert.match(cleaned, /1\. Step one\n2\. Step two/);
  assert.match(cleaned, /```html\n<!DOCTYPE html>\n<html>\n<body>\n    <h1>Hello<\/h1>\n<\/body>\n<\/html>\n```/);

  // 2. htmlToMarkdown merges consecutive Word monospace <p> paragraphs into a fenced code block.
  const wordMonoHtml = `
    <p>Install packages:</p>
    <p style="font-family: Consolas, monospace;">npm init -y</p>
    <p style="font-family: Consolas, monospace;">npm install express mongodb</p>
  `;
  const monoMd = htmlToMarkdown(wordMonoHtml);
  assert.match(monoMd, /```(?:bash)?\nnpm init -y\nnpm install express mongodb\n```/);

  // 3. Nested article.forum-post-container > .forumpost + Number of replies + page .modified + duplicate subfolder.
  const mock = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/course/view.php?id=50') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"cb50"};</script>
          <h1>Curveball Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_forum" data-id="601">
                <a class="aalink" href="/mod/forum/view.php?id=601"><span class="instancename">Announcements</span></a>
              </li>
              <li class="activity modtype_page" data-id="602">
                <a class="aalink" href="/mod/page/view.php?id=602"><span class="instancename">Handout</span></a>
              </li>
              <li class="activity modtype_folder" data-id="603">
                <a class="aalink" href="/mod/folder/view.php?id=603"><span class="instancename">Technical Demonstration</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (url.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: true }]));
      return;
    }
    if (url === '/mod/forum/view.php?id=601') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<div id="region-main"><a href="/mod/forum/discuss.php?d=9">Portfolio Guide</a></div>');
      return;
    }
    if (url === '/mod/forum/discuss.php?d=9') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <div id="region-main">
          <article class="forum-post-container">
            <div class="forumpost">
              <header><a href="/user/view.php?id=1">Dr Ada</a><time datetime="2026-12-20T11:23:00Z">20 Dec 2026</time></header>
              <div class="post-content-container">
                <p>Number of replies: 0</p>
                <p>Submit your portfolio on time.</p>
              </div>
            </div>
          </article>
        </div>
      `);
      return;
    }
    if (url === '/mod/page/view.php?id=602') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <div id="region-main"><div role="main">
          <p>Main guide body.</p>
          <div class="modified">Last modified: Tuesday, 17 November 2026, 2:00 PM</div>
        </div></div>
      `);
      return;
    }
    if (url === '/mod/folder/view.php?id=603') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <div id="region-main"><div class="foldertree">
          <a href="/pluginfile.php/9/mod_folder/content/0/Technical%20Demonstration/Demo.ipynb">Demo.ipynb</a>
        </div></div>
      `);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const scan = await scanCourse(
      client,
      { id: 50, fullname: 'Curveball Course', viewUrl: `${baseUrl}/course/view.php?id=50` },
      { expandActivities: true },
    );

    const forumItem = scan.items.find((it) => it.moduleType === 'forum');
    assert.ok(forumItem?.content);
    assert.equal((forumItem!.content!.match(/Submit your portfolio on time\./g) ?? []).length, 1);
    assert.doesNotMatch(forumItem!.content!, /Number of replies:/i);

    const pageItem = scan.items.find((it) => it.moduleType === 'page');
    assert.ok(pageItem?.content);
    assert.match(pageItem!.content!, /Updated 17 Nov 2026/);
    assert.doesNotMatch(pageItem!.content!, /Last modified:/i);

    const folderItem = scan.items.find((it) => it.moduleType === 'folder');
    assert.ok(folderItem);
    assert.equal(folderItem!.relativePath, '01 Week 1/03 Technical Demonstration/Demo.ipynb');
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
  }
});

test('.audits centralization & raw HTML snapshots: stores all metadata + sesskey-redacted Moodle HTML in .audits/ and excludes from ZIP', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-audits-raw-'));
  const mock = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/course/view.php?id=61') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"SECRET_SESS_999"};</script>
          <h1>Audit Vault Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_page" data-id="701">
                <a class="aalink" href="/mod/page/view.php?id=701"><span class="instancename">Raw Page</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (url.startsWith('/lib/ajax/service.php')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ error: true }]));
      return;
    }
    if (url === '/mod/page/view.php?id=701') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><div id="region-main"><p>Exact HTML content?sesskey=SECRET_SESS_999</p></div></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const client = new MoodleClient({ baseUrl });
    const scan = await scanCourse(
      client,
      { id: 61, fullname: 'Audit Vault Course', viewUrl: `${baseUrl}/course/view.php?id=61` },
      { expandActivities: true, outDir: tmpDir },
    );
    await syncCourses(client, [scan], { outDir: tmpDir });

    // Metadata lives cleanly inside .audits/, with zero _audit.json inside the course vault folder.
    await fs.access(getManifestPath(tmpDir));
    await fs.access(getCourseAuditPath(tmpDir, 'Audit Vault Course'));
    await assert.rejects(fs.access(path.join(tmpDir, 'Audit Vault Course', COURSE_AUDIT_FILENAME)));
    await assert.rejects(fs.access(path.join(tmpDir, MANIFEST_FILENAME)));

    // Exact raw Moodle HTML pages are captured in .audits/raw-html/course-61/ with sesskey redacted.
    const rawDir = getRawHtmlDir(tmpDir, 61);
    const courseRaw = await fs.readFile(path.join(rawDir, 'course.html'), 'utf8');
    const pageRaw = await fs.readFile(path.join(rawDir, 'page-701.html'), 'utf8');
    assert.match(courseRaw, /Audit Vault Course/);
    assert.doesNotMatch(courseRaw, /SECRET_SESS_999/);
    assert.match(courseRaw, /\[REDACTED\]/);
    assert.match(pageRaw, /Exact HTML content/);
    assert.doesNotMatch(pageRaw, /SECRET_SESS_999/);

    // ZIP packaging excludes .audits/ completely.
    assert.equal(isExcludedFromZip(`${AUDITS_DIRNAME}/manifest.json`, false), true);
    assert.equal(isExcludedFromZip(`${AUDITS_DIRNAME}/raw-html/course-61/course.html`, false), true);

    // Close the mock Moodle server completely to prove offline re-rendering sends 0 HTTP requests.
    await new Promise<void>((resolve) => mock.close(() => resolve()));

    // Simulate an older/imperfect Markdown conversion on disk, then run Clean & Reformat offline.
    const pageMdPath = path.join(tmpDir, 'Audit Vault Course', '01 Week 1', 'Raw Page.md');
    await fs.writeFile(pageMdPath, '# Raw Page\n\nStale broken conversion from older parser\n', 'utf8');

    const cleanupRes = await cleanExistingArchive(tmpDir, { dryRun: false });
    assert.equal(cleanupRes.markdownRerendered, 1, 'Should re-render stale Markdown directly from .audits/raw-html/ with 0 HTTP requests');
    const restoredMd = await fs.readFile(pageMdPath, 'utf8');
    assert.match(restoredMd, /Exact HTML content/);
    assert.doesNotMatch(restoredMd, /Stale broken conversion/);

    // Running Clean & Reformat a second time is idempotent (0 further re-renders).
    const secondRes = await cleanExistingArchive(tmpDir, { dryRun: false });
    assert.equal(secondRes.markdownRerendered, 0);
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('real-world Word CodeBlock boxes, GFM tables, bold-in-code, and renamed course folder cleanup', async () => {
  // 1. Word 1x1 layout table wrapping <p class="CodeBlock"> unwraps into a clean fenced block (not a Markdown table).
  const wordHtml = `
    <p><strong>File: </strong><code><strong>public/index.html</strong></code></p>
    <table><tbody><tr><td>
      <p class="CodeBlock"><span>&lt;button id="sync"&gt;</span></p>
      <p class="CodeBlock"><span>    Sync with MongoDB</span></p>
      <p class="CodeBlock"><span>&lt;/button&gt;</span></p>
    </td></tr></tbody></table>
    <table><tbody>
      <tr><th>Component</th><th>Description</th></tr>
      <tr><td><code>navigator</code></td><td>Browser-provided object</td></tr>
    </tbody></table>
  `;
  const md = htmlToMarkdown(wordHtml, 'https://moodle.local', undefined, { cleanMarkdownBody: true });
  assert.match(md, /\*\*File:\*\*\s+`public\/index\.html`/);
  assert.doesNotMatch(md, /`\*\*public\/index\.html\*\*`/);
  assert.match(md, /```html\n<button id="sync">\n    Sync with MongoDB\n<\/button>\n```/);
  assert.match(md, /\| Component \| Description \|\n\| --- \| --- \|\n\| `navigator` \| Browser-provided object \|/);
  assert.doesNotMatch(md, /```\n\| Component/);

  // 2. Syncing after adding a short course alias removes the old full-name course folder cleanly (zero duplicates).
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-course-rename-'));
  const mock = http.createServer((req, res) => {
    if (req.url?.includes('/course/view.php')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <h1>Mobile Application Development</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_page" data-id="801">
                <a class="aalink" href="/mod/page/view.php?id=801"><span class="instancename">Intro</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (req.url?.includes('/mod/page/view.php?id=801')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><div id="region-main"><div role="main"><p>Hello MAD</p></div></div></body></html>');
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
    const course = { id: 30, fullname: 'Mobile Application Development', viewUrl: `${baseUrl}/course/view.php?id=30` };
    const scan1 = await scanCourse(client, course, { expandActivities: true, outDir: tmpDir });
    await syncCourses(client, [scan1], { outDir: tmpDir });
    await fs.access(path.join(tmpDir, 'Mobile Application Development'));

    // Now re-sync with short alias "MAD" (even with force: true) -> old folder must be purged cleanly.
    const naming = { courseAliases: { '30': 'MAD' } };
    const scan2 = await scanCourse(client, course, { expandActivities: true, outDir: tmpDir, naming });
    await syncCourses(client, [scan2], { outDir: tmpDir, naming, force: true });

    await fs.access(path.join(tmpDir, 'MAD', 'MAD Index.md'));
    await assert.rejects(fs.access(path.join(tmpDir, 'Mobile Application Development')));
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('moodle bulk course ZIP: detects downloadcontent.php and extracts page/folder/resource in 1 ZIP request (0 individual GETs)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-bulk-zip-'));
  const zipStageDir = path.join(tmpDir, 'zip-stage');
  const outDir = path.join(tmpDir, 'out');
  const zipPath = path.join(tmpDir, 'course-90.zip');

  // Build a realistic Moodle "Download course content" ZIP structure using real Moodle `_.<contextid>` folder naming!
  await fs.mkdir(path.join(zipStageDir, 'Course_Bulk_.900', 'Page_Welcome_Guide_.4901', 'content'), { recursive: true });
  await fs.mkdir(path.join(zipStageDir, 'Course_Bulk_.900', 'Folder_Week_1_Materials_.4902', 'content'), { recursive: true });
  await fs.mkdir(path.join(zipStageDir, 'Course_Bulk_.900', 'File_Syllabus_.4903', 'content'), { recursive: true });
  await fs.mkdir(path.join(zipStageDir, 'Course_Bulk_.900', 'File_Lesson_1_-_Responsive_Web_D_.4904', 'content'), { recursive: true });
  await fs.mkdir(path.join(zipStageDir, 'Course_Bulk_.900', 'URL_External_Docs_.4905'), { recursive: true });
  await fs.writeFile(path.join(zipStageDir, 'Course_Bulk_.900', 'index.html'), '<html><body><h1>Bulk ZIP Course</h1></body></html>', 'utf8');
  await fs.writeFile(
    path.join(zipStageDir, 'Course_Bulk_.900', 'Page_Welcome_Guide_.4901', 'content', 'index.html'),
    '<html><body><div id="region-main"><div role="main"><p>Extracted from bulk ZIP!</p></div></div></body></html>',
    'utf8',
  );
  await fs.writeFile(path.join(zipStageDir, 'Course_Bulk_.900', 'Folder_Week_1_Materials_.4902', 'content', 'Slides.pdf'), '%PDF-1.4 slides', 'utf8');
  await fs.writeFile(path.join(zipStageDir, 'Course_Bulk_.900', 'Folder_Week_1_Materials_.4902', 'content', 'Notes.txt'), 'Week 1 notes', 'utf8');
  await fs.writeFile(path.join(zipStageDir, 'Course_Bulk_.900', 'File_Syllabus_.4903', 'content', 'Syllabus.pdf'), '%PDF-1.4 syllabus', 'utf8');
  await fs.writeFile(
    path.join(zipStageDir, 'Course_Bulk_.900', 'File_Lesson_1_-_Responsive_Web_D_.4904', 'content', 'Lesson 1 - Responsive Web Design Key Principles.pdf'),
    '%PDF-1.4 rwd-long-title',
    'utf8',
  );
  await fs.writeFile(
    path.join(zipStageDir, 'Course_Bulk_.900', 'URL_External_Docs_.4905', 'index.html'),
    '<html><body><a href="https://developer.mozilla.org/en-US/">MDN Docs</a></body></html>',
    'utf8',
  );
  await createCleanZipFile(zipStageDir, zipPath);
  const zipBuf = await fs.readFile(zipPath);

  // Verify pure-Node ZIP reader & Moodle course-ZIP parser directly.
  const parsedZip = parseMoodleCourseZip(parseZipBuffer(zipBuf));
  assert.equal(parsedZip.courseTitle, 'Bulk ZIP Course');
  assert.equal(parsedZip.byCmid.size, 5);
  assert.equal(parsedZip.totalFiles, 4);

  let downloadZipHits = 0;
  let individualActivityHits = 0;

  const mock = http.createServer((req, res) => {
    const u = req.url || '';
    if (u.includes('/course/view.php')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"testkey123"};</script>
          <a href="/course/downloadcontent.php?contextid=900">Download course content</a>
          <h1>Bulk ZIP Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_page" data-id="901">
                <a class="aalink" href="/mod/page/view.php?id=901"><span class="instancename">Welcome Guide</span></a>
              </li>
              <li class="activity modtype_folder" data-id="902">
                <a class="aalink" href="/mod/folder/view.php?id=902"><span class="instancename">Week 1 Materials</span></a>
              </li>
              <li class="activity modtype_resource" data-id="903">
                <a class="aalink" href="/mod/resource/view.php?id=903"><span class="instancename">Syllabus</span></a>
              </li>
              <li class="activity modtype_resource" data-id="904">
                <a class="aalink" href="/mod/resource/view.php?id=904"><span class="instancename">Lesson 1 - Responsive Web Design Key Principles</span></a>
              </li>
              <li class="activity modtype_url" data-id="905">
                <a class="aalink" href="/mod/url/view.php?id=905"><span class="instancename">External Docs</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (u.includes('/course/downloadcontent.php')) {
      downloadZipHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(zipBuf);
      return;
    }
    if (u.includes('/mod/') || u.includes('/pluginfile.php')) {
      individualActivityHits += 1;
      res.writeHead(500);
      res.end('Should not have fetched individual activity or file when present in bulk ZIP');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const detected = detectCourseDownloadContent(
      '<a href="/course/downloadcontent.php?contextid=900">Download</a>',
      baseUrl,
    );
    assert.equal(detected?.contextId, 900);

    const client = new MoodleClient({ baseUrl });
    const course = { id: 90, fullname: 'Bulk ZIP Course', viewUrl: `${baseUrl}/course/view.php?id=90` };
    const scan = await scanCourse(client, course, {
      expandActivities: true,
      outDir,
      useCourseZip: true,
    });
    assert.ok(scan.downloadContentUrl?.includes('/course/downloadcontent.php?contextid=900'));

    const summary = await syncCourses(client, [scan], { outDir, useCourseZip: true });
    assert.equal(downloadZipHits, 1, 'Should download the course bulk ZIP exactly once');
    assert.equal(individualActivityHits, 0, 'Should make 0 individual page/folder/resource GETs');
    assert.equal(summary.failed, 0);

    const pageMd = await fs.readFile(path.join(outDir, 'Bulk ZIP Course', '01 Week 1', 'Welcome Guide.md'), 'utf8');
    assert.match(pageMd, /Extracted from bulk ZIP!/);
    const slides = await fs.readFile(
      path.join(outDir, 'Bulk ZIP Course', '01 Week 1', '02 Week 1 Materials', 'Slides.pdf'),
      'utf8',
    );
    assert.equal(slides, '%PDF-1.4 slides');
    const syllabus = await fs.readFile(path.join(outDir, 'Bulk ZIP Course', '01 Week 1', 'Syllabus.pdf'), 'utf8');
    assert.equal(syllabus, '%PDF-1.4 syllabus');
    const longTitlePdf = await fs.readFile(
      path.join(outDir, 'Bulk ZIP Course', '01 Week 1', 'Lesson 1 - Responsive Web Design Key Principles.pdf'),
      'utf8',
    );
    assert.equal(longTitlePdf, '%PDF-1.4 rwd-long-title');
    const extLink = await fs.readFile(path.join(outDir, 'Bulk ZIP Course', '01 Week 1', 'External Docs.url'), 'utf8');
    assert.match(extLink, /https:\/\/developer\.mozilla\.org\/en-US\//);
    assert.equal(summary.zipExtracted, 4);
    assert.equal(summary.zipMissed, 0);
    await fs.access(path.join(getRawHtmlDir(outDir, 90), 'zip-inventory.json'));

    // Also verify upsertProfile() updates in-place by normalized baseUrl instead of creating duplicate entries.
    const profDir = path.join(tmpDir, 'prof-test');
    await upsertProfile(profDir, { label: 'Site A', baseUrl: 'https://moodle-a.example.edu/' });
    const afterEdit = await upsertProfile(profDir, { label: 'Site A Renamed', baseUrl: 'https://moodle-a.example.edu' });
    assert.equal(afterEdit.registry.profiles.length, 1, 'Editing/saving same baseUrl must not create duplicate profile');
    assert.equal(afterEdit.profile.label, 'Site A Renamed');
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('least-request folder ZIP & 3-way parity: Folder ZIP, Course ZIP, and normal sync produce byte-identical archives', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-zip-parity-'));
  const f951Stage = path.join(tmpDir, 'f951');
  const f951ZipPath = path.join(tmpDir, 'f951.zip');
  const courseStage = path.join(tmpDir, 'course-stage');
  const courseZipPath = path.join(tmpDir, 'course-95.zip');

  const files951: Record<string, string> = {
    'Deck.pdf': '%PDF-1.4 deck-bytes',
    'Lab.ipynb': '{"cells":[{"cell_type":"code","source":["print(1)"]}]}',
    'Data.csv': 'a,b\n1,2\n',
  };
  const file952 = { name: 'Single.pdf', body: '%PDF-1.4 single-file' };

  await fs.mkdir(f951Stage, { recursive: true });
  await fs.mkdir(path.join(courseStage, 'Folder_Multi_Files_951', 'content'), { recursive: true });
  await fs.mkdir(path.join(courseStage, 'Folder_Single_File_952', 'content'), { recursive: true });
  for (const [fn, body] of Object.entries(files951)) {
    await fs.writeFile(path.join(f951Stage, fn), body, 'utf8');
    await fs.writeFile(path.join(courseStage, 'Folder_Multi_Files_951', 'content', fn), body, 'utf8');
  }
  await fs.writeFile(path.join(courseStage, 'Folder_Single_File_952', 'content', file952.name), file952.body, 'utf8');
  await createCleanZipFile(f951Stage, f951ZipPath);
  await createCleanZipFile(courseStage, courseZipPath);
  const f951ZipBuf = await fs.readFile(f951ZipPath);
  const courseZipBuf = await fs.readFile(courseZipPath);

  let exposeCourseZip = false;
  const stats = { courseZip: 0, folderZip: 0, pluginFile: 0 };

  const mock = http.createServer((req, res) => {
    const u = req.url || '';
    if (u.includes('/course/view.php')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"paritykey"};</script>
          ${exposeCourseZip ? '<a href="/course/downloadcontent.php?contextid=950">Download course content</a>' : ''}
          <h1>Parity Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_folder" data-id="951">
                <a class="aalink" href="/mod/folder/view.php?id=951"><span class="instancename">Multi Files</span></a>
              </li>
              <li class="activity modtype_folder" data-id="952">
                <a class="aalink" href="/mod/folder/view.php?id=952"><span class="instancename">Single File</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (u.includes('/mod/folder/view.php?id=951')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body><div id="region-main"><div role="main"><div class="foldertree">
          <a href="/pluginfile.php/951/mod_folder/content/0/Deck.pdf">Deck.pdf</a>
          <a href="/pluginfile.php/951/mod_folder/content/0/Lab.ipynb">Lab.ipynb</a>
          <a href="/pluginfile.php/951/mod_folder/content/0/Data.csv">Data.csv</a>
        </div></div></div></body></html>
      `);
      return;
    }
    if (u.includes('/mod/folder/view.php?id=952')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body><div id="region-main"><div role="main"><div class="foldertree">
          <a href="/pluginfile.php/952/mod_folder/content/0/Single.pdf">Single.pdf</a>
        </div></div></div></body></html>
      `);
      return;
    }
    if (u.includes('/course/downloadcontent.php')) {
      stats.courseZip += 1;
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(courseZipBuf);
      return;
    }
    if (u.includes('/mod/folder/download_folder.php?id=951')) {
      stats.folderZip += 1;
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(f951ZipBuf);
      return;
    }
    if (u.includes('/pluginfile.php/')) {
      stats.pluginFile += 1;
      const fn = decodeURIComponent(u.split('?')[0]!.split('/').pop() || '');
      const body = fn === file952.name ? file952.body : files951[fn];
      if (body !== undefined) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(body);
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const snapshotTree = async (root: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    const walk = async (dir: string, rel: string) => {
      for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const abs = path.join(dir, ent.name);
        const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) await walk(abs, nextRel);
        else out[nextRel] = await fs.readFile(abs, 'utf8');
      }
    };
    await walk(root, '');
    return out;
  };

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const course = { id: 95, fullname: 'Parity Course', viewUrl: `${baseUrl}/course/view.php?id=95` };

    // Mode A: Normal individual GETs (useCourseZip: false)
    const outNormal = path.join(tmpDir, 'out-normal');
    const c1 = new MoodleClient({ baseUrl });
    const s1 = await scanCourse(c1, course, { expandActivities: true, outDir: outNormal, useCourseZip: false });
    await syncCourses(c1, [s1], { outDir: outNormal, useCourseZip: false });
    assert.equal(stats.courseZip, 0);
    assert.equal(stats.folderZip, 0);
    assert.equal(stats.pluginFile, 4, 'Normal mode downloads 4 individual files');

    // Mode B: Folder Bulk-ZIP (no course ZIP; 3-file folder uses 1 folder ZIP, 1-file folder uses 1 file GET)
    stats.courseZip = 0;
    stats.folderZip = 0;
    stats.pluginFile = 0;
    const outFolderZip = path.join(tmpDir, 'out-folder-zip');
    const c2 = new MoodleClient({ baseUrl });
    const s2 = await scanCourse(c2, course, { expandActivities: true, outDir: outFolderZip, useCourseZip: true });
    await syncCourses(c2, [s2], { outDir: outFolderZip, useCourseZip: true });
    assert.equal(stats.courseZip, 0);
    assert.equal(stats.folderZip, 1, 'Multi-file folder uses 1 download_folder.php ZIP request');
    assert.equal(stats.pluginFile, 1, 'Single-file folder skips ZIP overhead and uses 1 file GET');

    // Mode C: Course Bulk-ZIP (1 course ZIP, 0 folder ZIPs, 0 pluginfile GETs)
    stats.courseZip = 0;
    stats.folderZip = 0;
    stats.pluginFile = 0;
    exposeCourseZip = true;
    const outCourseZip = path.join(tmpDir, 'out-course-zip');
    const c3 = new MoodleClient({ baseUrl });
    const s3 = await scanCourse(c3, course, { expandActivities: true, outDir: outCourseZip, useCourseZip: true });
    await syncCourses(c3, [s3], { outDir: outCourseZip, useCourseZip: true });
    assert.equal(stats.courseZip, 1, 'Course Bulk-ZIP fetches 1 ZIP for the whole course');
    assert.equal(stats.folderZip, 0, 'Course Bulk-ZIP skips folder ZIPs');
    assert.equal(stats.pluginFile, 0, 'Course Bulk-ZIP makes 0 individual file GETs');

    // Strict 3-way parity check: every non-index content file across all 3 modes has identical path & bytes!
    const [treeA, treeB, treeC] = await Promise.all([
      snapshotTree(outNormal),
      snapshotTree(outFolderZip),
      snapshotTree(outCourseZip),
    ]);
    const contentKeys = (t: Record<string, string>) =>
      Object.keys(t)
        .filter((k) => !k.endsWith(' Index.md'))
        .sort();
    assert.deepEqual(contentKeys(treeB), contentKeys(treeA), 'Folder-ZIP file paths match Normal mode');
    assert.deepEqual(contentKeys(treeC), contentKeys(treeA), 'Course-ZIP file paths match Normal mode');
    for (const k of contentKeys(treeA)) {
      assert.equal(treeB[k], treeA[k], `Folder-ZIP bytes match Normal mode for ${k}`);
      assert.equal(treeC[k], treeA[k], `Course-ZIP bytes match Normal mode for ${k}`);
    }
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('smart incremental Course Bulk-ZIP threshold & per-sync request telemetry in .audits/requests.json', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moodle-inc-zip-'));
  const stageDir = path.join(tmpDir, 'stage');
  const outDir = path.join(tmpDir, 'out');
  const zipPath = path.join(tmpDir, 'course-99.zip');

  await fs.mkdir(path.join(stageDir, 'File_One_991', 'content'), { recursive: true });
  await fs.writeFile(path.join(stageDir, 'File_One_991', 'content', 'One.pdf'), '%PDF-1.4 one', 'utf8');
  await createCleanZipFile(stageDir, zipPath);
  const zipBuf = await fs.readFile(zipPath);

  let courseZipHits = 0;
  const mock = http.createServer((req, res) => {
    const u = req.url || '';
    if (u.includes('/course/view.php')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><body>
          <script>M.cfg = {"sesskey":"inckey"};</script>
          <a href="/course/downloadcontent.php?contextid=990">Download course content</a>
          <h1>Incremental ZIP Course</h1>
          <li class="section" data-sectionid="1" data-section="1">
            <div class="course-section-header"><span class="sectionname">Week 1</span></div>
            <ul class="section">
              <li class="activity modtype_resource" data-id="991">
                <a class="aalink" href="/mod/resource/view.php?id=991"><span class="instancename">One</span></a>
              </li>
            </ul>
          </li>
        </body></html>
      `);
      return;
    }
    if (u.includes('/course/downloadcontent.php')) {
      courseZipHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(zipBuf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const addr = mock.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  try {
    const course = { id: 99, fullname: 'Incremental ZIP Course', viewUrl: `${baseUrl}/course/view.php?id=99` };

    // 1. First sync (no existing audit): uses Course Bulk ZIP (1 hit)
    const c1 = new MoodleClient({ baseUrl });
    const s1 = await scanCourse(c1, course, { expandActivities: true, outDir, useCourseZip: true });
    const sum1 = await syncCourses(c1, [s1], { outDir, useCourseZip: true });
    assert.equal(courseZipHits, 1, 'First sync should use Course Bulk ZIP');
    assert.equal(sum1.courseZipsUsed, 1);

    // Record run telemetry into .audits/requests.json and verify runs[] persistence.
    await addRequestHistoryDelta(outDir, c1.stats, 7, new Date(), {
      action: 'sync',
      courses: 1,
      force: false,
      bulkZip: true,
      courseZipsUsed: sum1.courseZipsUsed,
      folderZipsUsed: sum1.folderZipsUsed,
      downloaded: sum1.downloaded,
      skipped: sum1.skipped,
    });
    const hist = await loadRequestHistory(outDir, 7);
    assert.equal(hist.file.runs?.length, 1);
    assert.equal(hist.file.runs?.[0]?.action, 'sync');
    assert.equal(hist.file.runs?.[0]?.courseZipsUsed, 1);
    assert.ok((hist.file.runs?.[0]?.total ?? 0) >= 2);

    // 2. Incremental re-sync (0 new files): skips Course Bulk ZIP completely (0 hits!)
    courseZipHits = 0;
    const c2 = new MoodleClient({ baseUrl });
    const s2 = await scanCourse(c2, course, { expandActivities: true, outDir, useCourseZip: true, skipKnownModules: true });
    const sum2 = await syncCourses(c2, [s2], { outDir, useCourseZip: true });
    assert.equal(courseZipHits, 0, 'Incremental sync with 0 new files must skip Course Bulk ZIP');
    assert.equal(sum2.courseZipsUsed, 0);

    // 3. Force re-sync: allows Course Bulk ZIP again (1 hit)
    courseZipHits = 0;
    const c3 = new MoodleClient({ baseUrl });
    const s3 = await scanCourse(c3, course, { expandActivities: true, outDir, useCourseZip: true, force: true });
    await syncCourses(c3, [s3], { outDir, useCourseZip: true, force: true });
    assert.equal(courseZipHits, 1, 'Force sync should allow Course Bulk ZIP');
  } finally {
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('safe defaults: getSafeDefaultSettings enforces zero-loss naming/cleanup and least-request sync options', () => {
  const safe = getSafeDefaultSettings({ '29': 'AI4C' });
  assert.equal(safe.naming.verbosity, 'full');
  assert.equal(safe.naming.cleanHumanNoise, false);
  assert.equal(safe.naming.shortenWeekLabels, false);
  assert.equal(safe.naming.folderTemplate, '');
  assert.equal(safe.naming.customTemplate, '');
  assert.deepEqual(safe.naming.courseAliases, { '29': 'AI4C' });
  assert.equal(safe.cleanup.markDuplicates, true);
  assert.equal(safe.cleanup.dedupeFiles, false);
  assert.equal(safe.cleanup.dedupeSectionLabels, false);
  assert.equal(safe.cleanup.cleanMarkdownBody, false);
  assert.equal(safe.skipKnownModules, true);
  assert.equal(safe.useCourseZip, true);
  assert.equal(safe.concurrency, 3);
  assert.equal(safe.force, false);
  assert.equal(safe.maxFileSizeMb, 0);
});
