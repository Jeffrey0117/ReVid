// A show and its seasons: searching what was said, episode guides from
// Wikipedia, and what each season folder holds.
const { ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const library = require('./library-file.cjs');
const librarySearch = require('./library-search.cjs');
const wikiEpisodes = require('./wiki-episodes.cjs');
const askEpisodes = require('./ask-episodes.cjs');

function registerShowLibrary() {
    // Find a line across everything transcribed, so "which episode was that
    // bit in" is a search rather than a scrub through six hours.
    ipcMain.handle('search-subtitles', async (_event, params) => {
        try {
            return librarySearch.search(params || {});
        } catch (e) {
            return { success: false, error: e.message, results: [] };
        }
    });

    // Pull a season's synopses from Wikipedia into the folder's library, so
    // "which episode was the one about the heist" is searchable even though
    // nobody in the episode ever says that.
    ipcMain.handle('import-episode-guide', async (_event, { folder, show } = {}) => {
        if (!folder || !show) return { success: false, error: 'Need a folder and a show name' };

        let names;
        try {
            names = fs.readdirSync(folder).filter(n => /\.(mp4|webm|mov|avi|mkv|m4v)$/i.test(n));
        } catch (e) {
            return { success: false, error: `Cannot read ${folder}` };
        }

        // The season comes from the files themselves rather than being asked
        // for; whichever season they mostly say they are is the one.
        const tally = new Map();
        const parsed = new Map();
        for (const name of names) {
            const se = wikiEpisodes.episodeFromName(name);
            if (!se) continue;
            parsed.set(name, se);
            tally.set(se.season, (tally.get(se.season) || 0) + 1);
        }
        if (parsed.size === 0) {
            return { success: false, error: 'No file here is named with a season and episode (S01E02).' };
        }
        const season = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];

        let found;
        try {
            found = await wikiEpisodes.fetchSeason(show, season);
        } catch (e) {
            return { success: false, error: e.message };
        }

        const byEpisode = new Map(found.episodes.map(e => [e.episode, e]));
        const byName = {};
        let matched = 0;
        for (const [name, se] of parsed) {
            if (se.season !== season) continue;
            const ep = byEpisode.get(se.episode);
            if (!ep) continue;
            byName[name] = ep;
            matched += 1;
        }
        if (matched === 0) {
            return { success: false, error: `"${found.page}" lists no episode matching these files.` };
        }

        const stored = library.setEpisodeGuide(folder, byName);
        if (!stored.success) return stored;
        return {
            success: true, matched, season,
            page: found.page, episodes: found.episodes.length,
            unmatched: parsed.size - matched
        };
    });

    // The same question literal search cannot answer: "which one is about
    // trust", where no episode says that word. Costs real money per ask, so
    // it only ever runs when explicitly asked for.
    ipcMain.handle('ask-episodes', async (_event, { folder, question, scope } = {}) => {
        if (!folder || !question) return { success: false, error: 'Need a folder and a question' };
        try {
            const folders = librarySearch.foldersInScope(folder, scope);
            return await askEpisodes.ask({ folders, question });
        } catch (e) {
            return { success: false, error: e.message, results: [] };
        }
    });

    // What the folder already knows about itself: which episodes have a
    // synopsis, which have subtitles. Drives the show browser, and stops the
    // guide button from offering work that is already done.
    ipcMain.handle('library-guides', (_event, { folder } = {}) => {
        if (!folder) return { success: false, error: 'No folder' };
        try {
            const lib = library.read(folder);
            const byName = {};
            let withGuide = 0;
            let withSubs = 0;
            for (const [name, entry] of Object.entries(lib?.videos || {})) {
                if (entry.guide) { byName[name] = entry.guide; withGuide += 1; }
                if (Array.isArray(entry.subs) && entry.subs.length) withSubs += 1;
            }
            return { success: true, byName, withGuide, withSubs };
        } catch (e) {
            return { success: false, error: e.message, byName: {} };
        }
    });

    // A show folder holds seasons, not videos, so the normal folder listing
    // finds nothing in it. This reads one level down and reports what is
    // there — which is what show mode needs to draw anything at all.
    const VIDEO_EXT = /\.(mp4|webm|mov|avi|mkv|m4v)$/i;

    const readSeason = (dir) => {
        let names;
        try { names = fs.readdirSync(dir).filter(n => VIDEO_EXT.test(n)); } catch (e) { return null; }
        if (names.length === 0) return null;

        let lib = null;
        try { lib = library.read(dir); } catch (e) { /* no library yet */ }
        const episodes = names.map((name) => {
            const entry = lib?.videos?.[name] || {};
            return {
                name,
                videoPath: path.join(dir, name),
                guide: entry.guide || null,
                hasSubs: Array.isArray(entry.subs) && entry.subs.length > 0,
                progress: entry.progress || null
            };
        });
        // Episode order, not alphabetical: "10" sorts before "2" otherwise.
        episodes.sort((a, b) => {
            const ea = a.guide?.episode ?? wikiEpisodes.episodeFromName(a.name)?.episode ?? 1e9;
            const eb = b.guide?.episode ?? wikiEpisodes.episodeFromName(b.name)?.episode ?? 1e9;
            return ea - eb || a.name.localeCompare(b.name);
        });
        return { name: path.basename(dir), folder: dir, episodes };
    };

    ipcMain.handle('show-seasons', (_event, { folder } = {}) => {
        if (!folder) return { success: false, error: 'No folder' };
        try {
            const here = readSeason(folder);
            // The folder itself holds episodes: it is one season, viewed directly.
            if (here) {
                return {
                    success: true, root: path.dirname(folder),
                    show: library.getShow(path.dirname(folder)) || library.getShow(folder),
                    seasons: [here], single: true
                };
            }

            const seasons = fs.readdirSync(folder, { withFileTypes: true })
                .filter(d => d.isDirectory())
                .map(d => readSeason(path.join(folder, d.name)))
                .filter(Boolean)
                .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

            return {
                success: true, root: folder,
                show: library.getShow(folder),
                seasons, single: false
            };
        } catch (e) {
            return { success: false, error: e.message, seasons: [] };
        }
    });

    // One action for a whole show: its own facts plus every season's
    // synopses, rather than making the user repeat it per folder.
    ipcMain.handle('import-show', async (_event, { folder, show, lang } = {}) => {
        if (!folder || !show) return { success: false, error: 'Need a folder and a show name' };

        let meta;
        try {
            meta = await wikiEpisodes.fetchShow(show, lang);
        } catch (e) {
            return { success: false, error: e.message };
        }
        library.setShow(folder, meta);

        // Season folders, or this folder if it is itself one season.
        let dirs;
        try {
            dirs = fs.readdirSync(folder, { withFileTypes: true })
                .filter(d => d.isDirectory())
                .map(d => path.join(folder, d.name));
        } catch (e) {
            dirs = [];
        }
        if (dirs.length === 0) dirs = [folder];

        let guided = 0;
        const failures = [];
        for (const dir of dirs) {
            let names;
            try { names = fs.readdirSync(dir).filter(n => VIDEO_EXT.test(n)); } catch (e) { continue; }
            if (names.length === 0) continue;

            const parsed = new Map();
            const tally = new Map();
            for (const n of names) {
                const se = wikiEpisodes.episodeFromName(n);
                if (!se) continue;
                parsed.set(n, se);
                tally.set(se.season, (tally.get(se.season) || 0) + 1);
            }
            if (parsed.size === 0) { failures.push(`${path.basename(dir)}: no SxxExx`); continue; }
            const season = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];

            let found;
            try {
                found = await wikiEpisodes.fetchSeason(show, season, lang);
            } catch (e) {
                failures.push(`${path.basename(dir)}: ${e.message}`);
                continue;
            }
            const byEpisode = new Map(found.episodes.map(e => [e.episode, e]));
            const byName = {};
            for (const [n, se] of parsed) {
                const ep = byEpisode.get(se.episode);
                if (ep) byName[n] = ep;
            }
            const stored = library.setEpisodeGuide(dir, byName);
            if (stored.success) guided += stored.applied;
        }

        return { success: true, show: meta, guided, seasons: dirs.length, failures };
    });

    // Record a folder as already trimmed, for seasons that were done before
    // any of this was written down.
    ipcMain.handle('mark-folder-cut', (_event, { folder, note } = {}) => {
        if (!folder) return { success: false, error: 'No folder' };
        try {
            return library.markFolderCut(folder, { note });
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('set-auto-next', (_event, { folder, on } = {}) => {
        if (!folder) return { success: false, error: 'No folder' };
        return { ...library.setAutoNext(folder, on), autoNext: Boolean(on) };
    });

    ipcMain.handle('get-auto-next', (_event, { folder } = {}) => ({
        success: true,
        autoNext: folder ? library.getAutoNext(folder) : false
    }));
}

module.exports = { registerShowLibrary };
