// What every main-process handler answers, and which ffmpeg commands it
// builds, written down before the handlers were moved out of main.cjs into
// their own modules. Moving code must leave all of it as it was.
//
// The recorded answers are in fixtures/mainIpc.golden.json. After a change
// that is MEANT to alter a handler, rewrite them with
//   REVID_UPDATE_GOLDEN=1 npm test
// and read the diff of that file before committing it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMainProcess, stable } from './mainProcessHarness.mjs';

const goldenPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mainIpc.golden.json');
const updating = process.env.REVID_UPDATE_GOLDEN === '1';
const golden = fs.existsSync(goldenPath) ? JSON.parse(fs.readFileSync(goldenPath, 'utf8')) : {};
const recorded = {};
// The recorded answers are only rewritten by a run that got through every
// test: a filtered or half-failed run would silently drop the rest of them.
let sawEveryTest = false;
let sceneBroke = false;

const main = await loadMainProcess();
const at = (...parts) => path.join(main.scratch, ...parts);
const put = (file, body = 'x') => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
};
const SRT = '1\n00:00:01,000 --> 00:00:02,000\nHello there\n\n2\n00:00:03,000 --> 00:00:04,500\nGeneral Kenobi\n';
const ZH = '1\n00:00:01,000 --> 00:00:02,000\n你好\n\n2\n00:00:03,000 --> 00:00:04,500\n將軍\n';

after(() => {
    if (updating && sawEveryTest && !sceneBroke) {
        fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
        fs.writeFileSync(goldenPath, JSON.stringify(recorded, null, 2) + '\n');
    } else if (updating) {
        console.error('mainIpc.golden.json left as it was: not every test in this file ran to the end.');
        process.exitCode = 1;
    }
    main.cleanup();
});

// One named situation: what the handler answered, the ffmpeg jobs it ran,
// what it told the window and which dialogs it opened.
async function scene(name, run) {
    main.state.ffmpeg.length = 0;
    main.state.sent.length = 0;
    main.state.dialogs.length = 0;
    main.state.partitions.length = 0;
    main.state.shell.length = 0;
    let result;
    try {
        result = await run();
    } catch (e) {
        sceneBroke = true;
        throw e;
    }
    const seen = { result };
    if (main.state.ffmpeg.length) seen.ffmpeg = [...main.state.ffmpeg];
    if (main.state.sent.length) seen.sent = [...main.state.sent];
    if (main.state.dialogs.length) seen.dialogs = [...main.state.dialogs];
    if (main.state.partitions.length) seen.partitions = [...main.state.partitions];
    if (main.state.shell.length) seen.shell = [...main.state.shell];
    const got = stable(seen, main);
    recorded[name] = got;
    if (!updating) assert.deepEqual(got, golden[name], `${name} no longer answers as recorded`);
}

const failing = (tail = 'boom') => ({ code: 1, cancelled: false, stderrTail: `noise\n${tail}\n` });
const pick = (filePath) => { main.state.dialogResult = { canceled: false, filePath, filePaths: [filePath] }; };
const cancel = () => { main.state.dialogResult = { canceled: true, filePaths: [] }; };

test('the same channels are registered, each once', async () => {
    await scene('channels', () => ({
        handle: [...main.handlers.keys()].sort(),
        on: [...main.listeners.keys()].sort(),
        twice: main.duplicates
    }));
});

test('start-up still puts its slow jobs off', async () => {
    await scene('deferred', () => main.state.timers.map(t => `${t.kind} ${t.ms}`).sort());
});

test('the single-file tools build the same ffmpeg commands', async () => {
    const input = at('tools', "it's a clip.mp4");
    const out = (name) => at('tools', 'out', name);
    put(out('it\'s a clip_0001.jpg'));
    await scene('screenshots jpg', () => main.invoke('extract-screenshots', {
        inputPath: input, outputDir: at('tools', 'out'), interval: 5, format: 'jpg', totalDuration: 60
    }));
    await scene('screenshots png, no duration, ffmpeg fails', () => {
        main.state.ffmpegResults.push(failing('disk full'));
        return main.invoke('extract-screenshots', { inputPath: input, outputDir: at('tools', 'out'), interval: 2, format: 'png' });
    });
    await scene('gif', () => main.invoke('create-gif', {
        inputPath: input, outputPath: put(out('a.gif'), 'gifdata'), startTime: 1.5, duration: 4, fps: 12, width: 480
    }));
    await scene('compress with resolution', () => main.invoke('compress-video', {
        inputPath: input, outputPath: out('c.mp4'), crf: 28, resolution: 1280, totalDuration: 90
    }));
    await scene('compress original size', () => main.invoke('compress-video', {
        inputPath: input, outputPath: out('c.mp4'), crf: 23, resolution: null
    }));
    for (const format of ['mp3', 'aac', 'm4a']) {
        await scene(`audio ${format}`, () => main.invoke('extract-audio', {
            inputPath: input, outputPath: out(`a.${format}`), format, totalDuration: 30
        }));
    }
    await scene('speed', () => main.invoke('speed-video', {
        inputPath: input, outputPath: out('s.mp4'), speed: 1.5, totalDuration: 60
    }));
    await scene('speed cancelled', () => {
        main.state.ffmpegResults.push({ code: 255, cancelled: true, stderrTail: '' });
        return main.invoke('speed-video', { inputPath: input, outputPath: out('s.mp4'), speed: 2, totalDuration: 60 });
    });
    await scene('concat', () => main.invoke('concat-videos', {
        inputPaths: [input, at('tools', 'b.mp4')], outputPath: out('joined.mp4'), totalDuration: 120
    }));
    await scene('cancel', () => main.invoke('cancel-ffmpeg', 'compress-video'));
});

test('crop and trim build the same commands and fall back the same way', async () => {
    const input = at('crop', 'in.mp4');
    const output = at('crop', 'out.mp4');
    const crop = { x: 10, y: 20, width: 640, height: 360 };
    const trim = { startTime: 3, endTime: 9.5 };
    await scene('crop + trim', () => main.invoke('crop-video', { inputPath: input, outputPath: output, crop, trim, totalDuration: 100 }));
    await scene('trim only, fast copy', () => main.invoke('crop-video', { inputPath: input, outputPath: output, crop: null, trim, fastCopy: true }));
    await scene('fast copy is ignored when cropping', () => main.invoke('crop-video', { inputPath: input, outputPath: output, crop, trim: null, fastCopy: true, totalDuration: 50 }));
    await scene('editor export has its own channel', () => main.invoke('crop-video', { inputPath: input, outputPath: output, crop: null, trim: null, totalDuration: 20, opId: 'editor-export' }));
    await scene('same file', () => main.invoke('crop-video', { inputPath: input, outputPath: at('crop', '.', 'in.mp4'), crop, trim }));
    await scene('bad numbers', () => main.invoke('crop-video', { inputPath: input, outputPath: output, crop: { ...crop, x: NaN }, trim }));
    await scene('fast copy fails, re-encodes once', () => {
        main.state.ffmpegResults.push(failing('codec not supported in container'));
        return main.invoke('crop-video', { inputPath: input, outputPath: output, crop: null, trim, fastCopy: true });
    });
    await scene('hardware encoder fails, software takes over', async () => {
        main.state.encoder = 'h264_nvenc';
        main.state.ffmpegResults.push(failing('nvenc: no device'));
        try {
            return await main.invoke('crop-video', { inputPath: input, outputPath: output, crop, trim: null, totalDuration: 40 });
        } finally {
            main.state.encoder = 'libx264';
        }
    });
    await scene('software fails: no second try, partial output removed', async () => {
        put(output, 'partial');
        main.state.ffmpegResults.push(failing('width not divisible by 2'));
        const result = await main.invoke('crop-video', { inputPath: input, outputPath: output, crop, trim: null, totalDuration: 40 });
        return { result, outputLeft: fs.existsSync(output) };
    });
    await scene('replace original: mp4 is swapped in place', async () => {
        const original = put(at('swap', 'a.mp4'), 'old');
        const temp = put(at('swap', 'a.revid-tmp.mp4'), 'n'.repeat(2048));
        const result = await main.invoke('crop-video', { inputPath: original, outputPath: temp, crop: null, trim, replaceOriginal: true });
        return { result, files: fs.readdirSync(at('swap')).sort(), size: fs.statSync(original).size };
    });
    await scene('replace original: another container becomes .mp4', async () => {
        const original = put(at('swap2', 'b.mkv'), 'old');
        const temp = put(at('swap2', 'b.revid-tmp.mp4'), 'n'.repeat(2048));
        const result = await main.invoke('crop-video', { inputPath: original, outputPath: temp, crop: null, trim, replaceOriginal: true });
        return { result, files: fs.readdirSync(at('swap2')).sort() };
    });
    await scene('replace original: an empty encode leaves the original', async () => {
        const original = put(at('swap3', 'c.mp4'), 'old');
        const temp = put(at('swap3', 'c.revid-tmp.mp4'), 'tiny');
        const result = await main.invoke('crop-video', { inputPath: original, outputPath: temp, crop: null, trim, replaceOriginal: true });
        return { result, files: fs.readdirSync(at('swap3')).sort() };
    });
    await scene('replace original: will not overwrite a .mp4 already there', async () => {
        const original = put(at('swap4', 'd.mkv'), 'old');
        put(at('swap4', 'd.mp4'), 'someone else');
        const temp = put(at('swap4', 'd.revid-tmp.mp4'), 'n'.repeat(2048));
        const result = await main.invoke('crop-video', { inputPath: original, outputPath: temp, crop: null, trim, replaceOriginal: true });
        return { result, files: fs.readdirSync(at('swap4')).sort() };
    });
});

test('batch cut, template scan and transcript cuts keep their rules', async () => {
    const a = put(at('cut', 'S01', 'Show.S01E01.mkv'), 'old');
    const b = put(at('cut', 'S01', 'Show.S01E02.mp4'), 'old');
    put(at('cut', 'S01', 'Show.S01E02-cut.mp4'), 'earlier run');
    await scene('batch cut: no jobs', () => main.invoke('batch-cut-videos', { jobs: [] }));
    await scene('batch cut: copies beside the originals', () => main.invoke('batch-cut-videos', {
        jobs: [{ inputPath: a, cutAt: 1200.5 }, { inputPath: b, cutAt: 0 }, { inputPath: b, cutAt: 900 }],
        fastCopy: true
    }));
    await scene('batch cut: re-encode, copy fails then cancel', () => {
        main.state.encoder = 'h264_qsv';
        main.state.ffmpegResults.push(failing('qsv init'), { code: 255, cancelled: true, stderrTail: '' });
        return main.invoke('batch-cut-videos', { jobs: [{ inputPath: a, cutAt: 60 }, { inputPath: b, cutAt: 60 }] })
            .finally(() => { main.state.encoder = 'libx264'; });
    });
    await scene('batch cut: replace originals', async () => {
        const original = put(at('cut', 'S02', 'Show.S02E01.mp4'), 'old');
        put(at('cut', 'S02', 'Show.S02E01.revid-tmp.mp4'), 'n'.repeat(4096));
        const result = await main.invoke('batch-cut-videos', { jobs: [{ inputPath: original, cutAt: 300 }], replaceOriginal: true, fastCopy: true });
        return { result, files: fs.readdirSync(at('cut', 'S02')).filter(n => n.endsWith('.mp4')).sort() };
    });
    await scene('scan: no targets', () => main.invoke('find-segment-matches', { templatePath: a, templateStart: 0, templateEnd: 10, targets: [] }));
    await scene('scan: template too short', () => main.invoke('find-segment-matches', { templatePath: a, templateStart: 5, templateEnd: 5.2, targets: [b] }));
    await scene('cut ranges: nothing picked', () => main.invoke('cut-ranges', { inputPath: a, ranges: [{ start: 5, end: 5 }], outputPath: at('cut', 'x.mp4') }));
    await scene('cut ranges: two ranges are cut then joined', () => main.invoke('cut-ranges', {
        inputPath: a, ranges: [{ start: 5, end: 9 }, { start: 20, end: 26 }], outputPath: at('cut', 'x.mp4')
    }));
    await scene('cut ranges: a failed part stops the run', () => {
        main.state.ffmpegResults.push(failing('bad range'));
        return main.invoke('cut-ranges', { inputPath: a, ranges: [{ start: 5, end: 9 }, { start: 20, end: 26 }], outputPath: at('cut', 'x.mp4') });
    });
    await scene('reel: nothing picked', () => main.invoke('render-reel', { inputPath: a, ranges: [] }));
    await scene('reel: no subtitles', () => main.invoke('render-reel', { inputPath: a, ranges: [{ start: 1, end: 2 }], segments: [] }));
    await scene('reel: no params', () => main.invoke('render-reel'));
});

test('subtitles are found, saved and queued as before', async () => {
    const withSidecar = put(at('subs', 'a.mp4'));
    put(at('subs', 'a.srt'), SRT);
    put(at('subs', 'a.zh.srt'), ZH);
    const bare = put(at('subs', 'b.mp4'));
    const cues = [{ start: 1, end: 2, text: 'One' }, { start: 3, end: 4, text: 'Two', zh: '二' }];

    await scene('whisper status', () => main.invoke('whisper-status'));
    await scene('whisper setup', () => main.invoke('whisper-setup'));
    await scene('transcribe: no file', () => main.invoke('transcribe-video', { videoPath: at('subs', 'nope.mp4') }));
    await scene('transcribe: has subtitles already', () => main.invoke('transcribe-video', { videoPath: withSidecar }));
    await scene('transcribe: whisper not set up', () => main.invoke('transcribe-video', { videoPath: bare }));
    await scene('retranscribe: no file', () => main.invoke('retranscribe-video', { videoPath: at('subs', 'nope.mp4') }));
    await scene('read subtitles: none asked', () => main.invoke('read-subtitles', {}));
    await scene('read subtitles: sidecar with translation', () => main.invoke('read-subtitles', { videoPath: withSidecar }));
    await scene('read subtitles: nothing there', () => main.invoke('read-subtitles', { videoPath: bare }));
    await scene('read chapters', async () => [
        await main.invoke('read-chapters', {}), await main.invoke('read-chapters', { videoPath: bare })
    ]);
    await scene('export srt: nothing to export', () => main.invoke('export-srt', { videoPath: bare }));
    await scene('save subtitles: nothing', () => main.invoke('save-subtitles', { videoPath: bare, cues: [] }));
    await scene('save subtitles, read back, export', async () => {
        const saved = await main.invoke('save-subtitles', { videoPath: bare, cues });
        const read = await main.invoke('read-subtitles', { videoPath: bare });
        const exported = await main.invoke('export-srt', { videoPath: bare, translated: true });
        return { saved, read, exported, srt: fs.readFileSync(at('subs', 'b.srt'), 'utf8'), zh: fs.readFileSync(at('subs', 'b.zh.srt'), 'utf8') };
    });
    await scene('queue folder: nothing', () => main.invoke('queue-folder-transcriptions', { videoPaths: [] }));
    await scene('queue folder: whisper not set up', () => main.invoke('queue-folder-transcriptions', { videoPaths: [bare] }));
    await scene('follow a folder', async () => [
        await main.invoke('get-folder-follow', { folder: at('subs') }),
        await main.invoke('set-folder-follow', { folder: at('subs'), on: false }),
        await main.invoke('get-folder-follow', { folder: at('subs') }),
        await main.invoke('set-folder-follow', { folder: at('subs'), on: true }),
        await main.invoke('get-folder-follow', { folder: at('subs') }),
        await main.invoke('set-folder-follow'),
        await main.invoke('get-folder-follow')
    ]);
    await scene('clear queue', () => main.invoke('clear-transcription-queue'));
    await scene('translate: nothing', () => main.invoke('translate-subtitles', { videoPath: bare, cues: [] }));
    await scene('translate: gemini needs a key', () => main.invoke('translate-subtitles', { videoPath: bare, cues, engine: 'gemini' }));
    await scene('ensure library', async () => Object.keys(await main.invoke('ensure-library', { folder: at('subs') }) || {}).sort());
    await scene('difficult words: no lines', () => main.invoke('dict-mark-difficult', { lines: [], options: null }));
});

test('a show folder is read the same way', async () => {
    for (const name of ['Show.S01E10.mkv', 'Show.S01E02.mp4', 'notes.txt', 'Extra.m4v']) put(at('show', 'Season 1', name));
    put(at('show', 'Season 2', 'Show.S02E01.mp4'));
    put(at('show', 'Empty', 'readme.txt'));
    put(at('plain', 'holiday.mp4'));

    await scene('seasons of a show', () => main.invoke('show-seasons', { folder: at('show') }));
    await scene('one season opened directly', () => main.invoke('show-seasons', { folder: at('show', 'Season 2') }));
    await scene('seasons: no folder', () => main.invoke('show-seasons'));
    await scene('seasons: folder missing', () => main.invoke('show-seasons', { folder: at('gone') }));
    await scene('guides', async () => [
        await main.invoke('library-guides', { folder: at('show', 'Season 1') }), await main.invoke('library-guides')
    ]);
    await scene('episode guide: needs both', () => main.invoke('import-episode-guide', { folder: at('show') }));
    await scene('episode guide: folder missing', () => main.invoke('import-episode-guide', { folder: at('gone'), show: 'Show' }));
    await scene('episode guide: no numbered files', () => main.invoke('import-episode-guide', { folder: at('plain'), show: 'Show' }));
    await scene('import show: needs both', () => main.invoke('import-show', { show: 'Show' }));
    await scene('ask: needs both', () => main.invoke('ask-episodes', { folder: at('show') }));
    await scene('search: nothing asked', () => main.invoke('search-subtitles'));
    await scene('mark folder cut', async () => [
        await main.invoke('mark-folder-cut'),
        Object.keys(await main.invoke('mark-folder-cut', { folder: at('show', 'Season 2'), note: 'done by hand' })).sort()
    ]);
    await scene('auto next', async () => [
        await main.invoke('get-auto-next', { folder: at('plain') }),
        await main.invoke('set-auto-next', { folder: at('plain'), on: true }),
        await main.invoke('get-auto-next', { folder: at('plain') }),
        await main.invoke('set-auto-next'),
        await main.invoke('get-auto-next')
    ]);
    await scene('reel renderer status', async () => Object.keys(await main.invoke('reel-renderer-status')).sort());
});

test('pickers, exports and .revid files answer the same', async () => {
    const dialogs = [
        ['open-video'], ['select-directory'], ['select-output-directory'], ['show-save-dialog', at('d', 'clip.mp4')],
        ['select-revid-file'], ['save-revid-file-dialog', 'mine.revid'], ['save-revid-file-dialog'],
        ['import-theater-data'], ['select-video-for-upload'], ['plugin-install'],
        ['save-pdf', { data: [1, 2, 3], defaultName: 'words.pdf' }], ['save-pdf', { data: [1] }],
        ['save-text-file', { data: [104, 105], defaultName: 'words.csv' }], ['save-text-file', { data: [104] }],
        ['export-theater-data', { data: { a: 1 }, defaultName: 'b.json' }], ['export-theater-data', { data: { a: 1 } }]
    ];
    for (const [i, [channel, arg]] of dialogs.entries()) {
        cancel();
        await scene(`${i} ${channel}: cancelled`, () => main.invoke(channel, arg));
    }
    await scene('picked: open video, folder', async () => {
        pick(at('d', 'v.mp4'));
        return [await main.invoke('open-video'), await main.invoke('select-directory'), await main.invoke('select-output-directory'),
            await main.invoke('select-revid-file'), await main.invoke('select-video-for-upload'), await main.invoke('save-revid-file-dialog', 'x.revid')];
    });
    await scene('saved: pdf, text, backup', async () => {
        fs.mkdirSync(at('d'), { recursive: true });
        pick(at('d', 'out.pdf'));
        const pdf = await main.invoke('save-pdf', { data: [37, 80, 68, 70], defaultName: 'w.pdf' });
        pick(at('d', 'out.csv'));
        const text = await main.invoke('save-text-file', { data: [104, 105], defaultName: 'w.csv' });
        pick(at('d', 'backup.json'));
        const backup = await main.invoke('export-theater-data', { data: { courses: [1] } });
        const back = await main.invoke('import-theater-data');
        pick(at('d', 'not-there.json'));
        const missing = await main.invoke('import-theater-data');
        pick(at('nowhere', 'deep', 'out.pdf'));
        const unwritable = await main.invoke('save-pdf', { data: [1] });
        return {
            pdf, text, backup, back, missing, unwritable,
            written: [fs.readFileSync(at('d', 'out.pdf'), 'utf8'), fs.readFileSync(at('d', 'out.csv'), 'utf8'), fs.readFileSync(at('d', 'backup.json'), 'utf8')]
        };
    });
    cancel();
    await scene('.revid files', async () => {
        const file = at('revid', 'one.revid');
        fs.mkdirSync(at('revid'), { recursive: true });
        return {
            write: await main.invoke('write-revid-file', { filePath: file, data: { type: 'revid', url: 'https://example.com' } }),
            text: fs.readFileSync(file, 'utf8'),
            read: await main.invoke('read-revid-file', file),
            readMissing: await main.invoke('read-revid-file', at('revid', 'none.revid')),
            writeNowhere: await main.invoke('write-revid-file', { filePath: at('no', 'dir', 'x.revid'), data: {} }),
            batch: await main.invoke('write-revid-files-batch', { dirPath: at('revid', 'many'), files: [{ fileName: 'a.revid', data: { n: 1 } }, { fileName: 'b.revid', data: { n: 2 } }] }),
            batchFiles: fs.readdirSync(at('revid', 'many')).sort()
        };
    });
    await scene('file stats', async () => {
        const f = put(at('stats', 'f.bin'), '12345');
        const r = await main.invoke('get-file-stats', [f, at('stats', 'gone.bin')]);
        const sizes = Object.fromEntries(Object.entries(r.stats).map(([k, v]) => [path.basename(k), [v.size, v.mtimeMs > 0]]));
        return { success: r.success, sizes, notAList: await main.invoke('get-file-stats', 'x') };
    });
    await scene('open path, plugins folder', async () => [
        await main.invoke('open-path', { target: at('d', 'out.pdf') }),
        Object.keys(await main.invoke('plugins-open-folder')),
        Object.keys(await main.invoke('plugins-list')).sort(),
        await main.invoke('update-status'),
        await main.invoke('install-update'),
        await main.invoke('grab-status'), await main.invoke('grab-rotate'), await main.invoke('lan-status')
    ]);
});

test('course pages, thumbnails, downloads and uploads keep their checks', async () => {
    await scene('course sessions', async () => [
        await main.invoke('create-persistent-session', 'udemy'), await main.invoke('create-persistent-session', 42),
        await main.invoke('clear-session', 'udemy'), await main.invoke('clear-session', '')
    ]);
    await scene('thumbnail checks', async () => {
        put(path.join(main.state.userData, 'thumbnails', 'course-1.jpg'), 'jpg');
        return [
            await main.invoke('fetch-thumbnail', { url: '', courseId: 'a' }),
            await main.invoke('fetch-thumbnail', { url: 'file:///etc/passwd', courseId: 'a' }),
            await main.invoke('fetch-thumbnail', { url: 'https://example.com', courseId: '../../x' }),
            await main.invoke('fetch-thumbnail', { url: 'https://example.com', courseId: 'course-1' })
        ];
    });
    cancel();
    await scene('download checks', async () => [
        await main.invoke('download-video', { url: '' }),
        await main.invoke('download-video', { url: 'ftp://example.com/a.mp4' }),
        await main.invoke('download-video', { url: 'https://example.com/a.mp4', filename: 'a.webm' }),
        await main.invoke('download-video', { url: 'https://example.com/live.m3u8', filename: 'live.m3u8' }),
        await main.invoke('download-video', { url: 'https://example.com/live.m3u8' })
    ]);
    await scene('pokkit upload needs a login', () => main.invoke('upload-to-pokkit', { filePath: at('up', 'v.mp4') }));
    await scene('upload: bad address', () => main.invoke('upload-video-file', { filePath: at('up', 'v.mp4'), config: { apiUrl: 'not a url' } }));

    const file = put(at('up', 'v.mp4'), 'video-bytes');
    const seen = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const boundary = /boundary=(.+)$/.exec(req.headers['content-type'])[1];
            seen.push({
                url: req.url, method: req.method,
                auth: req.headers.authorization || null, key: req.headers['x-api-key'] || null, extra: req.headers['x-extra'] || null,
                lengthDeclaredRight: Number(req.headers['content-length']) === Buffer.concat(chunks).length,
                body: Buffer.concat(chunks).toString('utf8').split(boundary).join('<B>')
            });
            res.writeHead(req.url.includes('broken') ? 500 : 200);
            res.end(req.url.includes('text') ? 'not json' : JSON.stringify({ url: 'https://cdn.example/v.mp4' }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await scene('upload: streamed as one multipart file', async () => {
            const results = [
                await main.invoke('upload-video-file', { filePath: file, config: { apiUrl: `${base}/api/upload?x=1`, authType: 'bearer', authToken: 'tok' } }),
                await main.invoke('upload-video-file', { filePath: file, config: { apiUrl: `${base}/key`, authType: 'apikey', authToken: 'k', customHeaders: '{"X-Extra":"yes"}' } }),
                await main.invoke('upload-video-file', { filePath: file, config: { apiUrl: `${base}/broken`, customHeaders: 'not json' } }),
                await main.invoke('upload-video-file', { filePath: file, config: { apiUrl: `${base}/text` } }),
                await main.invoke('upload-video-file', { filePath: at('up', 'gone.mp4'), config: { apiUrl: `${base}/x` } })
            ];
            return { results, requests: seen };
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the window messages have somewhere to go', async () => {
    await scene('renderer ready, mini player relays', () => {
        main.emit('renderer-ready');
        main.emit('mini-player-time-sync', { t: 12 });
        main.emit('mini-player-send', { t: 13 });
        return true;
    });
    // Keep this the last line of the last test in the file.
    sawEveryTest = true;
});
