import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { VideoViewer } from './features/viewer/VideoViewer';
import { VideoThumbnailGrid } from './components/VideoThumbnailGrid';
import { VideoThumbnailBar } from './components/VideoThumbnailBar';
import { useVideoFileSystem } from './hooks/useVideoFileSystem';
import { useKeyboardNav } from './hooks/useKeyboardNav';
import { useSortFilter, SORT_OPTIONS } from './hooks/useSortFilter';
import { getCachedMetadata } from './utils/videoMetadata';
import { usePins } from './hooks/usePins';
import { useI18n } from './i18n.jsx';
import { useTheme } from './theme.jsx';
import { useWebTheater } from './hooks/useWebTheater';
import { toLocalVideoUrl } from './utils/localVideoUrl';
import { toPlayableSrc, downloadNameFor } from './utils/remoteSource';
import { UpdateReadyNotice } from './components/UpdateReadyNotice';
import { TheaterSearchBox } from './components/TheaterSearchBox';
import { usePlaybackSpeed } from './hooks/usePlaybackSpeed';
import { TheaterSidebar } from './features/theater/TheaterSidebar';
import { CourseWebview } from './features/theater/CourseWebview';
import { YouTubePlayer } from './features/theater/YouTubePlayer';
import { MusicPlaylist } from './features/theater/MusicPlaylist';
import { useTheaterSync } from './features/sync/useTheaterSync';
import { SyncSettingsDialog } from './features/sync/SyncSettingsDialog';
import { FamilyDialog } from './features/family/FamilyDialog';
import { AddCourseDialog } from './features/theater/AddCourseDialog';
import { BatchRenameCourseDialog } from './features/theater/BatchRenameCourseDialog';
import { ExportDialog } from './features/theater/ExportDialog';
import { UploadSettings } from './features/theater/UploadSettings';
import { UploadDialog } from './features/theater/UploadDialog';
import { SpeedControl } from './components/SpeedControl';
import { InfoPanel } from './components/InfoPanel';
import { ShowBrowser } from './features/show/ShowBrowser';
import { FolderNav } from './components/FolderNav';
import { useFolderHistory } from './hooks/useFolderHistory';
import {
    Search as SearchIcon, Tv, GraduationCap, ArrowLeft, ArrowRight, ArrowUp, Link
} from './components/icons';
import { reloadPlugins, subscribeWebPlayback, setOpenUrlHandler } from './features/plugins/pluginRuntime';
import { PluginPanelHost } from './features/plugins/PluginPanelHost';
import { validateRevidFile } from './utils/revidFile';
import { detectPlatform } from './utils/platformDetect';
import { extractYouTubeVideoId } from './utils/youtubeUrl';
import { lazyDialog } from './utils/lazyDialog.jsx';

const VideoEditor = lazy(() => import('./features/editor/VideoEditor'));
// Tools and dialogs are fetched the first time they are opened: together they
// were a large part of what every launch had to download and run before the
// first picture, and most sessions open none of them.
const ScreenshotDialog = lazyDialog(() => import('./components/ScreenshotDialog'), 'ScreenshotDialog');
const GifDialog = lazyDialog(() => import('./components/GifDialog'), 'GifDialog');
const BatchCropDialog = lazyDialog(() => import('./components/BatchCropDialog'), 'BatchCropDialog');
const CompressDialog = lazyDialog(() => import('./components/CompressDialog'), 'CompressDialog');
const AudioDialog = lazyDialog(() => import('./components/AudioDialog'), 'AudioDialog');
const SpeedDialog = lazyDialog(() => import('./components/SpeedDialog'), 'SpeedDialog');
const BatchRenameDialog = lazyDialog(() => import('./components/BatchRenameDialog'), 'BatchRenameDialog');
const ConcatDialog = lazyDialog(() => import('./components/ConcatDialog'), 'ConcatDialog');
const PlayUrlDialog = lazyDialog(() => import('./components/PlayUrlDialog'), 'PlayUrlDialog');
const BatchCutDialog = lazyDialog(() => import('./components/BatchCutDialog'), 'BatchCutDialog');
const PluginsDialog = lazyDialog(() => import('./features/plugins/PluginsDialog'), 'PluginsDialog');
const StudyExportDialog = lazyDialog(() => import('./features/export/StudyExportDialog'), 'StudyExportDialog');
const ShareDialog = lazyDialog(() => import('./features/share/ShareDialog'), 'ShareDialog');
const TranscriptSearch = lazyDialog(() => import('./features/search/TranscriptSearch'), 'TranscriptSearch');

const getElectronAPI = () => window.electronAPI || null;

const SIDEBAR_POSITIONS = ['left', 'bottom'];
// Where YouTube videos opened by split playback (following another machine) land.
const SHARED_FOLDER_NAME = '一起播';

export default function App() {
    const { t, lang, setLang } = useI18n();
    const { theme, isDark, toggleTheme } = useTheme();

    const {
        files,
        currentIndex,
        currentVideo,
        loadFolder,
        openVideoFile,
        selectVideo,
        nextVideo,
        prevVideo,
        currentPath
    } = useVideoFileSystem();

    const [viewMode, setViewMode] = useState(() =>
        // Launched to open a video? Boot straight into the player, no grid flash.
        getElectronAPI()?.initialOpenFile
            ? 'viewer'
            : localStorage.getItem('revid-view-mode') || 'grid'
    );
    const [sidebarPosition, setSidebarPosition] = useState(() => {
        const saved = localStorage.getItem('revid-sidebar-position');
        return SIDEBAR_POSITIONS.includes(saved) ? saved : 'left';
    });
    const [gridSize, setGridSize] = useState(() =>
        localStorage.getItem('revid-grid-size') || 'medium'
    );

    const [isEditing, setIsEditing] = useState(false);
    // Shared playback position: { src, time }. The viewer and the editor both
    // read and write it, so switching between them lands on the same frame.
    const viewerTimeRef = useRef(null);
    // Background export job shown as a corner progress toast.
    const [exportJob, setExportJob] = useState(null);
    const exportJobRef = useRef(false);
    // Batch cut dialog context: { templatePath, start, end } | null.
    const [batchCutCtx, setBatchCutCtx] = useState(null);
    // Bumped to remount the viewer after a file is replaced on disk.
    const [viewerKey, setViewerKey] = useState(0);
    // Folder-wide background transcription: { running, pending, done }.
    const [subsQueue, setSubsQueue] = useState(null);
    // The viewer's transcript/wordbook panel takes real width on the right, so
    // toasts have to step aside or they land on the lines being read.
    const [rightPanelWidth, setRightPanelWidth] = useState(0);
    const [showSearch, setShowSearch] = useState(false);
    const [folderNavOpen, setFolderNavOpen] = useState(false);
    // Bumped on every jump so asking for the same moment twice still seeks.
    const [seekRequest, setSeekRequest] = useState(null);
    const [showScreenshots, setShowScreenshots] = useState(false);
    const [showGif, setShowGif] = useState(false);
    const [showBatchCrop, setShowBatchCrop] = useState(false);
    const [showCompress, setShowCompress] = useState(false);
    const [showAudio, setShowAudio] = useState(false);
    const [showSpeed, setShowSpeed] = useState(false);
    const [showBatchRename, setShowBatchRename] = useState(false);
    const [showConcat, setShowConcat] = useState(false);
    const [showPinnedOnly, setShowPinnedOnly] = useState(false);
    const [showSettingsMenu, setShowSettingsMenu] = useState(false);
    const [showPlugins, setShowPlugins] = useState(false);
    const [showStudyExport, setShowStudyExport] = useState(false);
    const [showShare, setShowShare] = useState(false);
    const [showAbout, setShowAbout] = useState(false);
    const [toast, setToast] = useState(null);
    const [alertModal, setAlertModal] = useState(null); // { message }
    const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(false);

    const { isPinned, togglePin, pinnedCount } = usePins();

    // Theater hooks
    const theater = useWebTheater();
    const theaterSync = useTheaterSync(theater);
    const [showSyncSettings, setShowSyncSettings] = useState(false);
    const [showFamily, setShowFamily] = useState(false);
    const { speed: theaterSpeed, selectSpeed: selectTheaterSpeed, SPEED_PRESETS } = usePlaybackSpeed();
    const [showPlayUrlDialog, setShowPlayUrlDialog] = useState(false);
    // A streamed URL is not a library item and is deliberately not pretended
    // into one: it has no folder, no siblings and no subtitles, and faking a
    // path would have every feature that reads one fail in its own way.
    const [remoteUrl, setRemoteUrl] = useState(null);
    const [showAddCourseDialog, setShowAddCourseDialog] = useState(false);
    const [showExportDialog, setShowExportDialog] = useState(false);
    const [showUploadSettings, setShowUploadSettings] = useState(false);
    const [showUploadDialog, setShowUploadDialog] = useState(false);
    const [showBatchRenameDialog, setShowBatchRenameDialog] = useState(false);
    const [showCourseListPanel, setShowCourseListPanel] = useState(false);
    const [theaterSidebarVisible, setTheaterSidebarVisible] = useState(true);
    const [showInfoPanel, setShowInfoPanel] = useState(false);
    const [dragOverGrid, setDragOverGrid] = useState(false);
    const [musicMinimized, setMusicMinimized] = useState(false);
    // A plugin (split playback) needs YouTube in a web page it can reach into,
    // not YouTube's own player. While it does, music folders play that way too.
    const [webPlayback, setWebPlayback] = useState(false);
    useEffect(() => subscribeWebPlayback(setWebPlayback), []);
    // Plugins can open what another machine is playing (split playback): a
    // stream goes to the viewer, the same way the LAN browser does; a YouTube
    // video opens in the theater — the course already there if there is one,
    // otherwise added to a "一起播" folder so it stays findable afterwards.
    const theaterRef = useRef(theater);
    theaterRef.current = theater;
    // Any link, from a plugin or pasted by hand: YouTube goes to the theater,
    // anything else straight to the viewer.
    const openAnyUrl = useCallback((url) => {
            const videoId = extractYouTubeVideoId(url);
            if (!videoId) { setRemoteUrl(url); setViewMode('viewer'); return; }
            const th = theaterRef.current;
            for (const folder of th.folders) {
                const course = folder.courses.find(c => !c.deletedAt && extractYouTubeVideoId(c.url) === videoId);
                if (course) {
                    th.selectFolder(folder.id);
                    th.openCourse(course.id);
                    setViewMode('theater');
                    return;
                }
            }
            const folder = th.folders.find(f => f.name === SHARED_FOLDER_NAME) || th.createFolder(SHARED_FOLDER_NAME, 'youtube');
            const course = th.addCourse(folder.id, { url: `https://www.youtube.com/watch?v=${videoId}`, platform: 'youtube' });
            th.selectFolder(folder.id);
            th.openCourse(course.id);
            setViewMode('theater');
    }, []);
    useEffect(() => {
        setOpenUrlHandler(openAnyUrl);
        return () => setOpenUrlHandler(null);
    }, [openAnyUrl]);
    const showMusicPlayer = !!theater.selectedFolder?.musicMode && !webPlayback;
    // Track-list sidebar beside the full music-album view (remembered).
    const [showMusicPlaylist, setShowMusicPlaylist] = useState(() => localStorage.getItem('revid-music-playlist') !== 'hidden');
    const toggleMusicPlaylist = useCallback(() => {
        setShowMusicPlaylist((prev) => {
            const next = !prev;
            localStorage.setItem('revid-music-playlist', next ? 'shown' : 'hidden');
            return next;
        });
    }, []);
    const [theaterView, setTheaterView] = useState(() => localStorage.getItem('revid-theater-view') || 'grid');
    const [dragCourseId, setDragCourseId] = useState(null);
    // Repeat mode for theater/music playback: off → all (wrap playlist) → one (single track).
    const [loopMode, setLoopMode] = useState(() => localStorage.getItem('revid-loop-mode') || 'all');
    // Text filter over the current folder's courses (by title / url).
    const [theaterSearch, setTheaterSearch] = useState('');

    const cycleLoop = useCallback(() => {
        setLoopMode((prev) => {
            const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off';
            localStorage.setItem('revid-loop-mode', next);
            return next;
        });
    }, []);

    // Courses in the selected folder that match the search box (case-insensitive).
    const theaterVisibleCourses = useMemo(() => {
        const q = theaterSearch.trim().toLowerCase();
        if (!q) return theater.activeCourses;
        return theater.activeCourses.filter((c) =>
            (c.title || '').toLowerCase().includes(q) || (c.url || '').toLowerCase().includes(q)
        );
    }, [theater.activeCourses, theaterSearch]);

    // Auto-hide info panel when no content to show
    useEffect(() => {
        const hasContent = viewMode === 'theater'
            ? !!theater.activeCourse
            : !!currentVideo;
        if (!hasContent && showInfoPanel) {
            setShowInfoPanel(false);
        }
    }, [viewMode, theater.activeCourse, currentVideo, showInfoPanel]);

    const theaterVideoStateRef = useRef(null);
    const [renamingCourseId, setRenamingCourseId] = useState(null);
    const [courseContextMenu, setCourseContextMenu] = useState(null); // { courseId, x, y }

    const handleAddCourse = useCallback(({ url, title, platform }) => {
        if (!theater.selectedFolderId) return;
        const folderId = theater.selectedFolderId;
        const course = theater.addCourse(folderId, { url, title, platform });
        theater.openCourse(course.id);

        // Async thumbnail fetch for non-YouTube platforms
        if (platform !== 'youtube') {
            const api = getElectronAPI();
            if (api?.fetchThumbnail) {
                api.fetchThumbnail(url, course.id).then((result) => {
                    if (result?.success && result.thumbnailPath) {
                        theater.updateCourseThumbnail(folderId, course.id, result.thumbnailPath);
                    }
                }).catch(() => {});
            }
        }
    }, [theater.selectedFolderId, theater.addCourse, theater.openCourse, theater.updateCourseThumbnail]);

    // Drag a URL (or several) onto the course grid to add them quickly, without
    // opening the Add dialog. Dropped courses are added but not auto-opened, so
    // you can drop a batch.
    const handleDropUrls = useCallback((e) => {
        e.preventDefault();
        setDragOverGrid(false);
        const dt = e.dataTransfer;
        const raw = (dt?.getData('text/uri-list') || dt?.getData('text/plain') || '').trim();
        const urls = raw.split(/\s+/).map((s) => s.trim()).filter((u) => /^https?:\/\//i.test(u));
        if (!urls.length) return;

        let folderId = theater.selectedFolderId;
        if (!folderId) folderId = theater.createFolder('YouTube')?.id;
        if (!folderId) return;

        const api = getElectronAPI();
        urls.forEach((url) => {
            const platform = detectPlatform(url).id;
            const course = theater.addCourse(folderId, { url, title: '', platform });
            if (platform !== 'youtube' && api?.fetchThumbnail && course?.id) {
                api.fetchThumbnail(url, course.id).then((r) => {
                    if (r?.success && r.thumbnailPath) theater.updateCourseThumbnail(folderId, course.id, r.thumbnailPath);
                }).catch(() => {});
            }
        });
        setToast(`${urls.length} ${t('urlsAdded')}`);
        setTimeout(() => setToast(null), 2000);
    }, [theater.selectedFolderId, theater.createFolder, theater.addCourse, theater.updateCourseThumbnail, t]);

    // Theater library failed to load from disk — saves are disabled for this
    // session so the on-disk data isn't overwritten; tell the user.
    useEffect(() => {
        if (theater.loadError) {
            setToast(t('theaterLoadError'));
            const id = setTimeout(() => setToast(null), 8000);
            return () => clearTimeout(id);
        }
    }, [theater.loadError, t]);

    // Library was restored from the .bak copy (main file was unreadable) —
    // the most recent change may be missing, so let the user know.
    useEffect(() => {
        if (theater.loadRecovered) {
            setToast(t('theaterLoadRecovered'));
            const id = setTimeout(() => setToast(null), 8000);
            return () => clearTimeout(id);
        }
    }, [theater.loadRecovered, t]);

    // Where to start playback. Music mode always starts from the beginning;
    // courses resume, but never at the very end (a finished track would
    // otherwise start at its tail, instantly end, and skip to the next).
    const getTheaterStartAt = useCallback(() => {
        const c = theater.activeCourse;
        if (!c) return 0;
        if (theater.selectedFolder?.musicMode) return 0;
        const p = c.progress;
        if (!p || !p.lastPosition) return 0;
        if (p.duration && p.lastPosition >= p.duration - 5) return 0;
        return p.lastPosition;
    }, [theater.activeCourse, theater.selectedFolder]);

    // Captured once per course open. Progress ticks update activeCourse every
    // few seconds; recomputing startAt each render would feed the players an
    // ever-changing value and re-trigger their seek effects mid-playback.
    const theaterStartAt = useMemo(
        () => getTheaterStartAt(),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [theater.activeCourseId]
    );

    // Toggle a folder's music mode. Turning it on starts the album right away
    // (plays the first track) so the button always does something visible;
    // an empty folder just hints to add songs.
    const handleToggleMusicMode = useCallback(() => {
        const folder = theater.selectedFolder;
        if (!folder) return;
        const turningOn = !folder.musicMode;
        theater.toggleMusicMode(folder.id);
        if (turningOn) {
            if (theater.activeCourses.length === 0) {
                setToast(t('musicModeEmpty'));
                setTimeout(() => setToast(null), 2500);
            } else if (!theater.activeCourse) {
                theater.openCourse(theater.activeCourses[0].id);
            }
        }
    }, [theater, t]);

    // Self-heal: whenever we are NOT in the minimized panel, make sure the OS
    // window has actually been restored to a normal size. Guards against the
    // window getting stuck at the tiny mini size while the UI shows the full
    // layout (e.g. after closing the course or leaving music mode). The main
    // process no-ops this when the window is already normal, so it's cheap.
    useEffect(() => {
        if (!musicMinimized) {
            getElectronAPI()?.setMusicMini?.(false);
        }
    }, [musicMinimized]);

    // If music playback is no longer active (course closed, music mode turned
    // off, folder/view switched) but we're still flagged as minimized, drop the
    // minimized state — the effect above then restores the window.
    useEffect(() => {
        const musicActive = viewMode === 'theater' && theater.activeCourse && theater.selectedFolder?.musicMode;
        if (!musicActive && musicMinimized) {
            setMusicMinimized(false);
        }
    }, [viewMode, theater.activeCourse, theater.selectedFolder?.musicMode, musicMinimized]);

    // Toggle the floating music mini-panel: shrink the whole window to just the
    // player (always-on-top, bottom-right) and hide the rest of the UI.
    const toggleMusicMini = useCallback(() => {
        setMusicMinimized((prev) => {
            const next = !prev;
            getElectronAPI()?.setMusicMini?.(next);
            return next;
        });
    }, []);

    // Live snapshot of the active theater selection. The player callbacks
    // below read through this ref so their identities stay stable — the
    // players' effects (webview listeners, injected detector scripts) depend
    // on those identities and must not re-run on every App render.
    const theaterRefs = useRef({ folderId: null, courseId: null, course: null, courses: [] });
    useEffect(() => {
        theaterRefs.current = {
            folderId: theater.selectedFolderId,
            courseId: theater.activeCourseId,
            course: theater.activeCourse,
            courses: theater.activeCourses,
        };
    }, [theater.selectedFolderId, theater.activeCourseId, theater.activeCourse, theater.activeCourses]);

    // Play the previous / next track in the current folder (wraps around).
    const playAdjacentCourse = useCallback((dir) => {
        const { courses, courseId } = theaterRefs.current;
        if (!courses || !courses.length) return;
        const idx = courses.findIndex((c) => c.id === courseId);
        if (idx < 0) return;
        const nextIdx = (idx + dir + courses.length) % courses.length;
        theater.openCourse(courses[nextIdx].id);
    }, [theater.openCourse]);

    const playNextCourse = useCallback(() => playAdjacentCourse(1), [playAdjacentCourse]);
    const playPrevCourse = useCallback(() => playAdjacentCourse(-1), [playAdjacentCourse]);

    // What happens when a track finishes in music mode. 'one' is handled inside
    // the player (it replays without firing this), so here we only handle
    // 'all' (wrap to the next track) and 'off' (advance, but stop after the last).
    const handleMusicEnded = useCallback(() => {
        if (loopMode === 'all') { playAdjacentCourse(1); return; }
        const { courses, courseId } = theaterRefs.current;
        const idx = courses.findIndex((c) => c.id === courseId);
        if (idx >= 0 && idx < courses.length - 1) theater.openCourse(courses[idx + 1].id);
    }, [loopMode, playAdjacentCourse, theater.openCourse]);

    const handleTheaterVideoState = useCallback((state) => {
        theaterVideoStateRef.current = state;
    }, []);

    // YouTube player reported the video's duration.
    const handleTheaterDurationDetected = useCallback((info) => {
        const { folderId, courseId } = theaterRefs.current;
        if (!folderId || !courseId) return;
        theater.updateProgress(folderId, courseId, { duration: info.duration });
    }, [theater.updateProgress]);

    // Webview detected the actual video page: record duration, and remember
    // the URL / click path so next open lands directly on the video.
    const handleWebviewVideoDetected = useCallback((info) => {
        const { folderId, courseId, course } = theaterRefs.current;
        if (!folderId || !courseId || !course) return;
        theater.updateProgress(folderId, courseId, { duration: info.duration });
        const urlChanged = info.pageUrl && info.pageUrl !== course.url;
        const hasNewClickPath = info.clickPath && info.clickPath.length > 0;
        if (urlChanged || hasNewClickPath) {
            theater.updateCourseUrl(folderId, courseId, info.pageUrl || course.url, info.clickPath || null);
        }
    }, [theater.updateProgress, theater.updateCourseUrl]);

    // Courses default their title to the URL — replace that (or an empty
    // title) with the real name reported by the player.
    const handleTheaterTitle = useCallback((ytTitle) => {
        const { folderId, courseId, course } = theaterRefs.current;
        if (!ytTitle || !course) return;
        const needsTitle = !course.title || course.title === course.url || /^https?:\/\//i.test(course.title);
        if (needsTitle) theater.renameCourse(folderId, courseId, ytTitle);
    }, [theater.renameCourse]);

    // While the music playlist is open, fill in real song names for tracks that
    // still have their URL as the title (one request at a time, once per track).
    const titleFetchTried = useRef(new Set());
    const musicPlaylistOpen = viewMode === 'theater' && !!theater.activeCourse
        && !!theater.selectedFolder?.musicMode && showMusicPlaylist && !musicMinimized;
    useEffect(() => {
        const api = getElectronAPI();
        if (!musicPlaylistOpen || !api?.fetchYouTubeTitle) return;
        const folderId = theater.selectedFolderId;
        const pending = theater.activeCourses.filter((c) =>
            (!c.title || /^https?:\/\//i.test(c.title)) && !titleFetchTried.current.has(c.id));
        let cancelled = false;
        (async () => {
            for (const course of pending) {
                if (cancelled) return;
                titleFetchTried.current.add(course.id);
                const result = await api.fetchYouTubeTitle(course.url).catch(() => null);
                if (result?.success && result.title) {
                    theater.renameCourse(folderId, course.id, result.title);
                }
            }
        })();
        return () => { cancelled = true; };
    }, [musicPlaylistOpen, theater.selectedFolderId, theater.activeCourses, theater.renameCourse]);

    const handleThumbnailCaptured = useCallback((thumbnail) => {
        const { folderId, courseId, course } = theaterRefs.current;
        if (!course || course.thumbnail) return;
        theater.updateCourseThumbnail(folderId, courseId, thumbnail);
    }, [theater.updateCourseThumbnail]);

    // Save progress and close course
    const handleCloseCourse = useCallback(() => {
        const state = theaterVideoStateRef.current;
        if (state && theater.selectedFolderId && theater.activeCourseId) {
            theater.updateProgress(theater.selectedFolderId, theater.activeCourseId, {
                lastPosition: state.currentTime,
                duration: state.duration
            });
        }
        theater.closeCourse();
        if (musicMinimized) {
            getElectronAPI()?.setMusicMini?.(false);
            setMusicMinimized(false);
        }
    }, [theater.selectedFolderId, theater.activeCourseId, theater.updateProgress, theater.closeCourse, musicMinimized]);

    // Import .revid / JSON backup
    const handleImport = useCallback(async () => {
        const api = getElectronAPI();
        if (!api) return;

        const selectResult = await api.selectRevidFile();
        if (!selectResult?.success || !selectResult.filePaths) return;

        for (const filePath of selectResult.filePaths) {
            const readResult = await api.readRevidFile(filePath);
            if (!readResult?.success || !readResult.data) continue;

            const data = readResult.data;
            const validation = validateRevidFile(data);
            if (!validation.valid) continue;

            if (data.type === 'revid-collection') {
                const result = theater.importJsonBackup(data, 'merge');
                if (result.success) {
                    setToast(t('importSuccess'));
                    setTimeout(() => setToast(null), 2000);
                }
            } else {
                if (!theater.selectedFolderId) {
                    const folder = theater.createFolder('Imported');
                    theater.importRevidFile(data, folder.id);
                } else {
                    theater.importRevidFile(data);
                }
                setToast(t('importSuccess'));
                setTimeout(() => setToast(null), 2000);
            }
        }
    }, [theater, t]);

    // Handle .revid file opened externally (double-click / file association)
    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.onOpenRevidFile) return;

        api.onOpenRevidFile(({ data }) => {
            if (!data) return;
            const validation = validateRevidFile(data);
            if (!validation.valid) return;

            setViewMode('theater');

            if (data.type === 'revid-collection') {
                theater.importJsonBackup(data, 'merge');
            } else {
                if (!theater.selectedFolderId) {
                    const folder = theater.createFolder('Imported');
                    const result = theater.importRevidFile(data, folder.id);
                    if (result?.success && result.course) {
                        theater.openCourse(result.course.id);
                    }
                } else {
                    const result = theater.importRevidFile(data);
                    if (result?.success && result.course) {
                        theater.openCourse(result.course.id);
                    }
                }
            }
        });
    }, [theater]);

    // Handle a plain video file opened externally ("Open with ReVid" / double-click):
    // play that exact file in viewer mode instead of the last-used folder / Desktop.
    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.onOpenVideoFile) return;

        api.onOpenVideoFile(({ filePath }) => {
            if (!filePath) return;
            openVideoFile(filePath);
            setViewMode('viewer');
        });
    }, [openVideoFile]);

    // A link sent over from the browser extension. The save dialog is the
    // confirmation: a click in a browser should not put a file on disk
    // without the user seeing where it goes, and reusing downloadVideo means
    // this is the same already-tested path as pasting a link by hand.
    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.onGrabUrl) return undefined;
        return api.onGrabUrl(({ url }) => {
            if (!url) return;
            api.downloadVideo?.(url, downloadNameFor(url));
        });
    }, []);

    // Signal the main process that file-open listeners are wired, so a video the
    // app was launched with ("Open with ReVid") opens immediately instead of
    // after a fixed delay.
    useEffect(() => {
        getElectronAPI()?.notifyReady?.();
    }, []);

    // The main process restores the saved "pin on top" choice at launch; sync
    // the toolbar button with it.
    useEffect(() => {
        getElectronAPI()?.getAlwaysOnTop?.().then((result) => {
            if (result?.success) setIsAlwaysOnTop(result.alwaysOnTop);
        }).catch(() => {});
    }, []);

    const toggleAlwaysOnTop = useCallback(async () => {
        const api = getElectronAPI();
        if (!api?.setAlwaysOnTop) return;
        const result = await api.setAlwaysOnTop(!isAlwaysOnTop);
        if (result?.success) {
            setIsAlwaysOnTop(result.alwaysOnTop);
        }
    }, [isAlwaysOnTop]);

    // Don't persist the view mode during an "Open with" session — it was forced
    // to 'viewer' and shouldn't clobber the user's real default.
    const launchedWithFileRef = useRef(!!getElectronAPI()?.initialOpenFile);
    useEffect(() => {
        if (launchedWithFileRef.current) return;
        localStorage.setItem('revid-view-mode', viewMode);
    }, [viewMode]);
    useEffect(() => { localStorage.setItem('revid-sidebar-position', sidebarPosition); }, [sidebarPosition]);
    useEffect(() => { localStorage.setItem('revid-grid-size', gridSize); }, [gridSize]);

    // Theater: 3-second progress save (including paused state)
    useEffect(() => {
        if (viewMode !== 'theater' || !theater.activeCourseId || !theater.selectedFolderId) return;

        const intervalId = setInterval(() => {
            const state = theaterVideoStateRef.current;
            if (!state) return;

            theater.updateProgress(theater.selectedFolderId, theater.activeCourseId, {
                lastPosition: state.currentTime,
                duration: state.duration
            });
        }, 3000);

        return () => clearInterval(intervalId);
    }, [viewMode, theater.activeCourseId, theater.selectedFolderId, theater.updateProgress]);

    const {
        displayFiles,
        sortBy, setSortBy,
        sortDir, toggleSortDir,
        filterExt, setFilterExt,
        availableExtensions,
        originalIndexOf,
        displayIndexOf
    } = useSortFilter(files);

    const displayCurrentIndex = useMemo(
        () => displayIndexOf(currentIndex),
        [displayIndexOf, currentIndex]
    );

    const gridFiles = useMemo(
        () => showPinnedOnly ? displayFiles.filter(f => isPinned(f)) : displayFiles,
        [displayFiles, showPinnedOnly, isPinned]
    );

    useKeyboardNav({
        onNext: nextVideo,
        onPrev: prevVideo,
        enabled: viewMode === 'viewer' && !isEditing && !batchCutCtx
    });

    useEffect(() => {
        const handleKeyDown = (e) => {
            if (e.key === 'Escape') {
                // While files are being rewritten on disk, Escape must not
                // switch views: mounting the grid opens handles on the very
                // files batch cut / replace are about to rename.
                if (batchCutCtx || (exportJob?.status === 'running' && exportJob.replacingPath)) return;
                if (isEditing) {
                    setIsEditing(false);
                } else if (viewMode === 'theater') {
                    if (theater.activeCourseId) {
                        handleCloseCourse();
                    } else {
                        setViewMode('grid');
                    }
                } else if (viewMode === 'viewer' || viewMode === 'show') {
                    setViewMode('grid');
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isEditing, viewMode, batchCutCtx, exportJob]);

    const handleOpenFolder = useCallback(async () => {
        const api = getElectronAPI();
        if (!api) return;
        const dir = await api.selectDirectory();
        if (dir) {
            loadFolder(dir);
            // A folder of seasons has nothing for the grid to show, so land
            // on the view that can actually render it.
            const seasons = api.listSubfoldersWithVideos?.(dir) || [];
            const videos = api.getFilesInDirectory(dir) || [];
            setViewMode(videos.length === 0 && seasons.length > 0 ? 'show' : 'grid');
        }
    }, [loadFolder]);

    const handleSelectVideoFromGrid = useCallback((gridIdx) => {
        const file = gridFiles[gridIdx];
        if (!file) return;
        const originalIdx = files.indexOf(file);
        if (originalIdx >= 0) {
            selectVideo(originalIdx);
            setViewMode('viewer');
        }
    }, [selectVideo, gridFiles, files]);

    // A search hit names a moment in a file that may be in another season's
    // folder, so open the file first and let the viewer land on the line.
    const jumpToHit = useCallback((hit) => {
        const src = toLocalVideoUrl(hit.videoPath);
        // reapply() reads this when the new video's metadata arrives; the
        // seekRequest covers the case where that video is already open.
        viewerTimeRef.current = { src, time: hit.start };
        setSeekRequest({ src, time: hit.start, nonce: Date.now() });
        openVideoFile(hit.videoPath);
        setViewMode('viewer');
    }, [openVideoFile]);

    // Walking the tree without the OS picker. A folder of seasons has no
    // videos of its own, so it lands in show mode rather than an empty grid.
    const enterFolder = useCallback((dir) => {
        const api = getElectronAPI();
        if (!api || !dir) return;
        loadFolder(dir);
        const videos = api.getFilesInDirectory(dir) || [];
        const seasons = api.listSubfoldersWithVideos?.(dir) || [];
        setViewMode(videos.length === 0 && seasons.length > 0 ? 'show' : 'grid');
    }, [loadFolder]);

    const history = useFolderHistory(enterFolder);

    // Everything that navigates on purpose goes through here so back and
    // forward know about it; stepping through history calls enterFolder
    // directly, which is why recording lives outside it.
    const goToFolder = useCallback((dir) => {
        enterFolder(dir);
        history.record(dir);
    }, [enterFolder, history]);

    // The folder arrived at by startup, the picker or an episode jump still
    // belongs in history, however it got there.
    useEffect(() => {
        if (currentPath) history.record(currentPath);
    }, [currentPath, history]);

    // Folders are swept unless switched off, so assume on until told.
    const [follow, setFollow] = useState(true);

    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.getFolderFollow || !currentPath) { setFollow(true); return; }
        let dropped = false;
        api.getFolderFollow(currentPath).then(r => {
            if (!dropped) setFollow(Boolean(r.follow));
        });
        return () => { dropped = true; };
    }, [currentPath]);

    const toggleFollow = useCallback(async () => {
        const api = getElectronAPI();
        if (!api?.setFolderFollow || !currentPath) return;
        const next = !follow;
        const r = await api.setFolderFollow(currentPath, next);
        if (r.success) {
            setFollow(next);
            // Start immediately rather than waiting for the next folder open.
            if (next && files.length > 0) api.queueFolderTranscriptions?.(files).catch(() => {});
            else setSubsQueue(null);
        }
    }, [currentPath, follow, files]);

    const parentOf = useMemo(() => {
        const api = getElectronAPI();
        if (!api || !currentPath) return null;
        const up = api.path.dirname(currentPath);
        return up && up !== currentPath ? up : null;
    }, [currentPath]);

    // An episode picked in show mode usually lives in a season folder one
    // level down from the one being browsed, so this switches folders as
    // well as files — the show view is the only place that can happen.
    const openEpisode = useCallback((videoPath) => {
        viewerTimeRef.current = null;
        openVideoFile(videoPath);
        setViewMode('viewer');
    }, [openVideoFile]);

    const toggleGridSize = useCallback(() => {
        setGridSize(current => {
            const s = ['small', 'medium', 'large'];
            return s[(s.indexOf(current) + 1) % s.length];
        });
    }, []);

    const toggleSidebarPosition = useCallback(() => {
        setSidebarPosition(current => {
            const idx = SIDEBAR_POSITIONS.indexOf(current);
            return SIDEBAR_POSITIONS[(idx + 1) % SIDEBAR_POSITIONS.length];
        });
    }, []);

    // Background export: the editor hands over a prepared ffmpeg job and
    // closes; progress lives in a corner toast so the viewer stays usable.
    const handleEditorExport = useCallback(async ({ params, label }) => {
        const api = getElectronAPI();
        if (!api) return;
        if (exportJobRef.current) {
            setToast(t('exportBusy'));
            setTimeout(() => setToast(null), 2500);
            return;
        }

        setIsEditing(false);
        const replacingPath = params.replaceOriginal ? params.inputPath : null;
        exportJobRef.current = true;
        setExportJob({ label, pct: 0, status: 'running', replacingPath });

        let result;
        try {
            // opId gives this job its own cancel scope + progress channel so
            // it can't collide with BatchCropDialog's 'crop-video' jobs.
            result = await api.cropVideo({ ...params, opId: 'editor-export' }, (pct) => {
                setExportJob(job => (job && job.status === 'running' ? { ...job, pct } : job));
            });
        } catch (err) {
            result = { success: false, error: err.message || String(err) };
        }
        exportJobRef.current = false;

        if (result.success) {
            if (replacingPath) {
                // The file on disk changed (possibly under a new .mp4 name when
                // the source wasn't mp4): forget the old playback position,
                // re-read the folder, and remount the viewer on the new file.
                viewerTimeRef.current = null;
                openVideoFile(result.newPath || replacingPath);
                setViewerKey(k => k + 1);
            }
            setExportJob({ label, pct: 100, status: 'done', replacingPath: null });
            setTimeout(() => setExportJob(job => (job?.status === 'done' ? null : job)), 4000);
        } else if (result.cancelled) {
            setExportJob(null);
        } else {
            setExportJob({ label, status: 'error', error: result.error, replacingPath: null });
        }
    }, [t, openVideoFile]);

    const handleOpenBatchCut = useCallback((template) => {
        setIsEditing(false);
        setBatchCutCtx(template);
    }, []);

    const handleBatchCutClose = useCallback(() => {
        setBatchCutCtx(null);
        // Batch cut may have rewritten files in place or created new "-cut"
        // files — re-read the folder and remount the viewer.
        viewerTimeRef.current = null;
        if (currentVideo) openVideoFile(currentVideo);
        else if (currentPath) loadFolder(currentPath);
        setViewerKey(k => k + 1);
    }, [currentVideo, currentPath, openVideoFile, loadFolder]);

    // Opening a folder queues every video without subtitles for background
    // transcription, so the library fills in while the user watches instead of
    // each video only being transcribed when it is first opened.
    // Opening a folder creates (or tops up) its .revid library, which also
    // pulls in any .srt files written before the library existed.
    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.ensureLibrary || !currentPath) return;
        api.ensureLibrary(currentPath).catch(() => {});
    }, [currentPath]);

    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.queueFolderTranscriptions || files.length === 0) return;
        if (localStorage.getItem('revid-auto-subs') === 'off') return;
        let cancelled = false;
        // Let the current video claim the queue first.
        const timer = setTimeout(() => {
            if (!cancelled) api.queueFolderTranscriptions(files).catch(() => {});
        }, 4000);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [files]);

    // Load user plugins once the app is up. A plugin that fails to activate is
    // reported in the plugins dialog rather than breaking startup.
    useEffect(() => {
        let cancelled = false;
        reloadPlugins().then((r) => {
            if (cancelled || !r.plugins) return;
            const failed = r.plugins.filter(p => p.enabled && !p.activated && p.error);
            for (const p of failed) console.error(`[plugin:${p.id}] ${p.error}`);
        });
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        const api = getElectronAPI();
        if (!api?.onTranscriptionQueue) return;
        let doneCount = 0;
        return api.onTranscriptionQueue((e) => {
            if (e.type === 'done') doneCount += 1;
            if (e.type === 'cleared') doneCount = 0;
            setSubsQueue(
                e.running || e.pending > 0
                    ? { running: e.running, pending: e.pending, done: doneCount }
                    : null
            );
        });
    }, []);

    const videoSrc = useMemo(() => {
        // A URL goes to the player untouched; toLocalVideoUrl would
        // percent-encode its slashes and colons into nonsense.
        if (remoteUrl) return toPlayableSrc(remoteUrl);
        if (!currentVideo) return null;
        return toLocalVideoUrl(currentVideo);
    }, [remoteUrl, currentVideo]);

    const videoDuration = useMemo(() => {
        if (!videoSrc) return 0;
        const meta = getCachedMetadata(videoSrc);
        return meta?.duration || 0;
    }, [videoSrc]);

    const folderName = useMemo(() => {
        if (!currentPath) return '';
        const api = getElectronAPI();
        if (api?.path?.basename) return api.path.basename(currentPath);
        return currentPath.split(/[\\/]/).pop() || currentPath;
    }, [currentPath]);

    const sidebarIcon = useMemo(() => {
        if (sidebarPosition === 'left') {
            return (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect width="18" height="18" x="3" y="3" rx="2" />
                    <path d="M9 3v18" />
                </svg>
            );
        }
        return (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect width="18" height="18" x="3" y="3" rx="2" />
                <path d="M3 15h18" />
            </svg>
        );
    }, [sidebarPosition]);

    const sidebarTitle = useMemo(() => {
        return sidebarPosition === 'left' ? t('switchToBottom') : t('switchToLeft');
    }, [sidebarPosition, t]);

    const winBtn = {
        width: 46, height: 32, display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: 'none', background: 'transparent', color: theme.textSecondary, cursor: 'pointer',
        WebkitAppRegion: 'no-drag'
    };

    return (
        <div
            data-theme={isDark ? 'dark' : 'light'}
            style={{
                width: '100%', height: '100%',
                display: 'flex', flexDirection: 'column',
                background: theme.bg, color: theme.text,
                overflow: 'hidden', userSelect: 'none'
            }}
        >
            {/* Custom title bar (frameless window). Hidden in the music mini-panel. */}
            <div
                onDoubleClick={() => getElectronAPI()?.maximizeWindow?.()}
                style={{
                    flexShrink: 0, height: 32,
                    display: musicMinimized ? 'none' : 'flex',
                    alignItems: 'center', justifyContent: 'space-between',
                    background: theme.bgTertiary,
                    borderBottom: `1px solid ${theme.border}`,
                    WebkitAppRegion: 'drag', paddingLeft: 10
                }}
            >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 500, color: theme.textSecondary }}>
                    <img src="/logo.png" alt="" style={{ width: 15, height: 15, borderRadius: 3 }} />
                    <span>ReVid</span>
                </div>
                <div style={{ display: 'flex', height: '100%', WebkitAppRegion: 'no-drag' }}>
                    <button onClick={() => getElectronAPI()?.minimizeWindow?.()} title="Minimize" style={winBtn}
                        onMouseEnter={e => e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                        <svg width="11" height="11" viewBox="0 0 12 12"><rect x="1" y="5.5" width="10" height="1" fill="currentColor" /></svg>
                    </button>
                    <button onClick={() => getElectronAPI()?.maximizeWindow?.()} title="Maximize" style={winBtn}
                        onMouseEnter={e => e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}>
                        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.1"><rect x="1.5" y="1.5" width="9" height="9" /></svg>
                    </button>
                    <button onClick={() => getElectronAPI()?.closeWindow?.()} title="Close" style={winBtn}
                        onMouseEnter={e => { e.currentTarget.style.background = '#e81123'; e.currentTarget.style.color = '#fff'; }}
                        onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = theme.textSecondary; }}>
                        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="M1 1l10 10M11 1L1 11" /></svg>
                    </button>
                </div>
            </div>

            {/* Toolbar (hidden when the window is shrunk to the music mini-panel) */}
            <div style={{
                flexShrink: 0, height: 52,
                display: musicMinimized ? 'none' : 'flex', alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 16px',
                background: theme.bgTertiary,
                backdropFilter: 'blur(12px)',
                WebkitBackdropFilter: 'blur(12px)',
                borderBottom: `1px solid ${theme.border}`
            }}>
                {/* Left: Folder + Count + View Toggle */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    {folderNavOpen && currentPath && (
                        <FolderNav
                            folder={currentPath}
                            onNavigate={goToFolder}
                            onPick={handleOpenFolder}
                            onClose={() => setFolderNavOpen(false)}
                        />
                    )}

                    {/* Back / forward / up, where a file manager keeps them. */}
                    <div style={{
                        display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0,
                        padding: 2, borderRadius: 8, background: theme.inputBg
                    }}>
                        {[
                            { key: 'back', Icon: ArrowLeft, on: history.back, enabled: history.canBack, title: t('navBack') },
                            { key: 'fwd', Icon: ArrowRight, on: history.forward, enabled: history.canForward, title: t('navForward') },
                            { key: 'up', Icon: ArrowUp, on: () => goToFolder(parentOf), enabled: Boolean(parentOf), title: t('folderUp') }
                        ].map(({ key, Icon: Arrow, on, enabled, title }) => (
                            <button
                                key={key}
                                onClick={on}
                                disabled={!enabled}
                                title={title}
                                style={{
                                    width: 26, height: 24, borderRadius: 6,
                                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                                    cursor: enabled ? 'pointer' : 'default',
                                    color: theme.textSecondary,
                                    opacity: enabled ? 1 : 0.28,
                                    background: 'transparent'
                                }}
                                onMouseEnter={(e) => {
                                    if (enabled) e.currentTarget.style.background = theme.hoverBg;
                                }}
                                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
                            >
                                <Arrow size={15} />
                            </button>
                        ))}
                    </div>

                    {/* The name still opens the picker, as it always did —
                        replacing that with a panel took away the only way to
                        go somewhere else. Walking in place is the chevron. */}
                    <button
                        className="btn btn-ghost"
                        onClick={handleOpenFolder}
                        title={t('openFolder')}
                        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                        </svg>
                        <span style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {folderName || t('openFolder')}
                        </span>
                    </button>

                    {currentPath && (
                        <button
                            className="btn btn-ghost"
                            title={t('folderTree')}
                            onClick={(e) => { e.stopPropagation(); setFolderNavOpen(o => !o); }}
                            style={{
                                marginLeft: -6, padding: '4px 5px', borderRadius: 6,
                                fontSize: 10, color: theme.textTertiary,
                                background: folderNavOpen ? theme.hoverBg : undefined
                            }}
                        >
                            {'▾'}
                        </button>
                    )}

                    {files.length > 0 && (
                        <span style={{ fontSize: 12, color: theme.textTertiary, fontVariantNumeric: 'tabular-nums' }}>
                            {viewMode === 'viewer' && currentIndex >= 0
                                ? `${currentIndex + 1} / ${files.length}`
                                : filterExt !== 'all'
                                    ? `${displayFiles.length} / ${files.length} ${t('videos')}`
                                    : `${files.length} ${t('videos')}`
                            }
                        </span>
                    )}

                    {/* Following a folder is what licences the background
                        sweep. Visible so it is never a surprise. */}
                    {currentPath && files.length > 0 && (
                        <button
                            className="btn btn-ghost"
                            title={follow ? t('followOnHint') : t('followOffHint')}
                            onClick={toggleFollow}
                            style={{
                                display: 'flex', alignItems: 'center', gap: 5,
                                padding: '4px 9px', borderRadius: 7, fontSize: 11, fontWeight: 600,
                                color: follow ? theme.accent : theme.textTertiary,
                                background: follow ? theme.accentBg : undefined
                            }}
                        >
                            <GraduationCap size={14} />
                            {follow ? t('followOn') : t('followOff')}
                        </button>
                    )}

                    {currentPath && (
                        <button
                            className="btn btn-ghost"
                            title={t('searchTitle')}
                            onClick={() => setShowSearch(true)}
                            style={{ padding: 7, borderRadius: 8, display: 'flex' }}
                        >
                            <SearchIcon size={17} />
                        </button>
                    )}

                    {/* Background transcription. It reports on work the user
                        did not start, so it lives in the toolbar rather than
                        floating over what they are actually watching. */}
                    {subsQueue && (() => {
                        const done = subsQueue.done + (subsQueue.running ? 1 : 0);
                        const total = done + subsQueue.pending;
                        return (
                            <button
                                className="btn btn-ghost"
                                title={`${t('subsQueueRunning')} ${done}/${total}${subsQueue.running ? ` — ${subsQueue.running.split(/[\\/]/).pop()}` : ''}\n${t('subsQueueStop')}`}
                                onClick={() => {
                                    getElectronAPI()?.clearTranscriptionQueue?.();
                                    setSubsQueue(null);
                                }}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 6,
                                    padding: '4px 8px', borderRadius: 7,
                                    fontSize: 11, color: theme.textTertiary,
                                    fontVariantNumeric: 'tabular-nums'
                                }}
                            >
                                <span className="revid-pulse" style={{
                                    width: 6, height: 6, borderRadius: '50%',
                                    background: theme.accent, flexShrink: 0
                                }} />
                                {`${t('subsQueueShort')} ${done}/${total}`}
                            </button>
                        );
                    })()}

                    {files.length > 0 && (
                        <button
                            className="btn btn-ghost"
                            onClick={() => setViewMode(prev => prev === 'grid' ? 'viewer' : 'grid')}
                            title={viewMode === 'grid' ? t('switchToViewer') : t('switchToGrid')}
                            style={{
                                padding: 7, borderRadius: 8, display: 'flex',
                                color: viewMode === 'grid' ? theme.accent : undefined,
                                background: viewMode === 'grid' ? theme.accentBg : undefined
                            }}
                        >
                            {viewMode === 'grid' ? (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" />
                                    <rect x="14" y="14" width="7" height="7" /><rect x="3" y="14" width="7" height="7" />
                                </svg>
                            ) : (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <rect width="18" height="18" x="3" y="3" rx="2" />
                                </svg>
                            )}
                        </button>
                    )}

                    {/* Not gated on files: the show folder holds seasons, so
                        it has none of its own and this is exactly where the
                        show view is wanted. */}
                    {currentPath && (
                        <button
                            className="btn btn-ghost"
                            onClick={() => setViewMode(prev => prev === 'show' ? 'grid' : 'show')}
                            title={t('showMode')}
                            style={{
                                padding: 7, borderRadius: 8, display: 'flex',
                                color: viewMode === 'show' ? theme.accent : undefined,
                                background: viewMode === 'show' ? theme.accentBg : undefined
                            }}
                        >
                            <Tv size={18} />
                        </button>
                    )}

                    {/* Paste a link: watch it now, or keep it */}
                    <button
                        className="btn btn-ghost"
                        onClick={() => setShowPlayUrlDialog(true)}
                        title={t('playUrl')}
                        style={{ padding: 7, borderRadius: 8, display: 'flex' }}
                    >
                        <Link size={18} />
                    </button>

                    {/* Plugin panels that work in any mode (split playback) */}
                    <div style={{ position: 'relative', zIndex: 50, display: 'flex', gap: 6 }}>
                        <PluginPanelHost context="toolbar" />
                    </div>

                    {/* Online video mode toggle */}
                    <button
                        className="btn btn-ghost"
                        onClick={() => setViewMode(prev => prev === 'theater' ? 'grid' : 'theater')}
                        title={t('theaterMode')}
                        style={{
                            padding: 7, borderRadius: 8, display: 'flex',
                            color: viewMode === 'theater' ? theme.accent : undefined,
                            background: viewMode === 'theater' ? theme.accentBg : undefined
                        }}
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="10" />
                            <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
                            <path d="M2 12h20" />
                        </svg>
                    </button>

                    {/* Add URL — theater mode with folder selected (REPIC pattern) */}
                    {viewMode === 'theater' && theater.selectedFolderId && (
                        <>
                            <button
                                onClick={() => setShowAddCourseDialog(true)}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 6,
                                    padding: '6px 12px', borderRadius: 8,
                                    fontSize: 12, fontWeight: 500,
                                    background: isDark ? 'rgba(59,130,246,0.2)' : 'rgba(91,142,201,0.15)',
                                    color: theme.accent,
                                    border: 'none', cursor: 'pointer',
                                    transition: 'background 0.15s'
                                }}
                                onMouseEnter={e => e.currentTarget.style.background = isDark ? 'rgba(59,130,246,0.3)' : 'rgba(91,142,201,0.25)'}
                                onMouseLeave={e => e.currentTarget.style.background = isDark ? 'rgba(59,130,246,0.2)' : 'rgba(91,142,201,0.15)'}
                            >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                </svg>
                                {t('addCourseUrl')}
                            </button>
                            {/* Music-album mode toggle */}
                            <button
                                onClick={handleToggleMusicMode}
                                title={t('musicMode')}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 6,
                                    padding: '6px 12px', borderRadius: 8,
                                    fontSize: 12, fontWeight: 500, border: 'none', cursor: 'pointer',
                                    background: theater.selectedFolder?.musicMode
                                        ? theme.accent
                                        : (isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)'),
                                    color: theater.selectedFolder?.musicMode ? '#fff' : (isDark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.6)')
                                }}
                            >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
                                </svg>
                                {t('musicMode')}
                            </button>
                        </>
                    )}
                </div>

                {/* Center: Tools (viewer) or Sort/Filter (grid) */}
                <div style={{ display: 'flex', alignItems: 'center' }}>
                    {viewMode === 'viewer' && currentVideo && (
                        <div style={{
                            display: 'flex', alignItems: 'center', gap: 1,
                            padding: '2px 4px', borderRadius: 12,
                            border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}`,
                            background: isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)',
                            color: isDark ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.5)'
                        }}>
                            {/* Crop */}
                            <button className="btn btn-ghost" onClick={() => setIsEditing(true)} title={t('cropVideo')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <circle cx="6" cy="6" r="3" /><path d="M8.12 8.12 12 12" />
                                    <path d="M20 4 8.12 15.88" /><circle cx="6" cy="18" r="3" />
                                    <path d="M14.8 14.8 20 20" />
                                </svg>
                            </button>
                            {/* Screenshots */}
                            <button className="btn btn-ghost" onClick={() => setShowScreenshots(true)} title={t('screenshots')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
                                    <circle cx="12" cy="13" r="3" />
                                </svg>
                            </button>
                            {/* GIF */}
                            <button className="btn btn-ghost" onClick={() => setShowGif(true)} title={t('createGif')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18" />
                                    <path d="M7 2v20" /><path d="M17 2v20" />
                                    <path d="M2 12h20" /><path d="M2 7h5" /><path d="M2 17h5" />
                                    <path d="M17 7h5" /><path d="M17 17h5" />
                                </svg>
                            </button>
                            {/* Compress */}
                            <button className="btn btn-ghost" onClick={() => setShowCompress(true)} title={t('compress')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" />
                                    <line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" />
                                </svg>
                            </button>
                            {/* Audio */}
                            <button className="btn btn-ghost" onClick={() => setShowAudio(true)} title={t('extractAudio')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M9 18V5l12-2v13" />
                                    <circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
                                </svg>
                            </button>
                            {/* Speed */}
                            <button className="btn btn-ghost" onClick={() => setShowSpeed(true)} title={t('speedOutput')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m12 14 4-4" />
                                    <path d="M3.34 19a10 10 0 1 1 17.32 0" />
                                </svg>
                            </button>

                            <div style={{ width: 1, height: 20, margin: '0 3px', background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }} />

                            {/* Batch Crop */}
                            <button className="btn btn-ghost" onClick={() => setShowBatchCrop(true)} title={t('batchCrop')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M6 2v14a2 2 0 0 0 2 2h14" /><path d="M18 22V8a2 2 0 0 0-2-2H2" />
                                </svg>
                            </button>
                            {/* Rename */}
                            <button className="btn btn-ghost" onClick={() => setShowBatchRename(true)} title={t('batchRename')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="4 7 4 4 20 4 20 7" /><line x1="9" y1="20" x2="15" y2="20" />
                                    <line x1="12" y1="4" x2="12" y2="20" />
                                </svg>
                            </button>
                            {/* Concat */}
                            <button className="btn btn-ghost" onClick={() => setShowConcat(true)} title={t('concatVideos')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m8 6 4-4 4 4" /><path d="M12 2v10.3a4 4 0 0 1-1.172 2.872L4 22" />
                                    <path d="m20 22-5-5" />
                                </svg>
                            </button>

                            <div style={{ width: 1, height: 20, margin: '0 3px', background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }} />

                            {/* Export / Upload */}
                            <button className="btn btn-ghost" onClick={() => setShowUploadDialog(true)} title={t('export')} style={{ padding: 6, borderRadius: 8, display: 'flex' }}>
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                    <polyline points="17 8 12 3 7 8" />
                                    <line x1="12" y1="3" x2="12" y2="15" />
                                </svg>
                            </button>
                        </div>
                    )}

                    {viewMode === 'grid' && files.length > 0 && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                            <select
                                value={sortBy}
                                onChange={(e) => setSortBy(e.target.value)}
                                style={{
                                    background: theme.inputBg,
                                    color: theme.textSecondary,
                                    border: `1px solid ${theme.borderSecondary}`,
                                    borderRadius: 4,
                                    padding: '3px 6px',
                                    fontSize: 11,
                                    cursor: 'pointer',
                                    outline: 'none'
                                }}
                            >
                                {SORT_OPTIONS.map(opt => (
                                    <option key={opt.value} value={opt.value}>
                                        {t(`sort${opt.value.charAt(0).toUpperCase()}${opt.value.slice(1)}`)}
                                    </option>
                                ))}
                            </select>
                            <button
                                className="btn btn-ghost"
                                onClick={toggleSortDir}
                                title={sortDir === 'asc' ? t('ascending') : t('descending')}
                                style={{ padding: 4, fontSize: 12, lineHeight: 1 }}
                            >
                                {sortDir === 'asc' ? (
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="m3 8 4-4 4 4" /><path d="M7 4v16" />
                                        <path d="M11 12h4" /><path d="M11 16h7" /><path d="M11 20h10" />
                                    </svg>
                                ) : (
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="m3 16 4 4 4-4" /><path d="M7 20V4" />
                                        <path d="M11 4h10" /><path d="M11 8h7" /><path d="M11 12h4" />
                                    </svg>
                                )}
                            </button>

                            {availableExtensions.length > 1 && (
                                <select
                                    value={filterExt}
                                    onChange={(e) => setFilterExt(e.target.value)}
                                    style={{
                                        background: theme.inputBg,
                                        color: theme.textSecondary,
                                        border: `1px solid ${theme.borderSecondary}`,
                                        borderRadius: 4,
                                        padding: '3px 6px',
                                        fontSize: 11,
                                        cursor: 'pointer',
                                        outline: 'none'
                                    }}
                                >
                                    <option value="all">{t('allTypes')}</option>
                                    {availableExtensions.map(ext => (
                                        <option key={ext} value={ext}>{ext.toUpperCase()}</option>
                                    ))}
                                </select>
                            )}

                            {pinnedCount > 0 && (
                                <button
                                    className="btn btn-ghost"
                                    onClick={() => setShowPinnedOnly(prev => !prev)}
                                    title={showPinnedOnly ? t('showAll') : t('showPinnedOnly')}
                                    style={{
                                        padding: '4px 8px', fontSize: 11,
                                        color: showPinnedOnly ? theme.pin : undefined,
                                        background: showPinnedOnly ? (isDark ? 'rgba(251,191,36,0.1)' : 'rgba(217,119,6,0.1)') : undefined,
                                        display: 'flex', alignItems: 'center', gap: 4
                                    }}
                                >
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill={showPinnedOnly ? theme.pin : 'none'} stroke="currentColor" strokeWidth="2">
                                        <path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                                    </svg>
                                    {pinnedCount}
                                </button>
                            )}

                            <button
                                className="btn btn-ghost"
                                onClick={toggleGridSize}
                                title="Toggle grid size"
                                style={{ padding: '4px 8px', fontSize: 10, letterSpacing: 1 }}
                            >
                                {gridSize === 'small' ? t('gridSmall') : gridSize === 'medium' ? t('gridMedium') : t('gridLarge')}
                            </button>

                            {/* Export / Upload button */}
                            <button
                                onClick={() => setShowUploadDialog(true)}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 4,
                                    padding: '4px 10px', borderRadius: 6,
                                    fontSize: 11, fontWeight: 500,
                                    background: isDark ? 'rgba(59,130,246,0.15)' : 'rgba(91,142,201,0.12)',
                                    color: theme.accent,
                                    border: 'none', cursor: 'pointer',
                                    transition: 'background 0.15s'
                                }}
                                onMouseEnter={e => e.currentTarget.style.background = isDark ? 'rgba(59,130,246,0.25)' : 'rgba(91,142,201,0.2)'}
                                onMouseLeave={e => e.currentTarget.style.background = isDark ? 'rgba(59,130,246,0.15)' : 'rgba(91,142,201,0.12)'}
                            >
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                    <polyline points="17 8 12 3 7 8" />
                                    <line x1="12" y1="3" x2="12" y2="15" />
                                </svg>
                                {t('export')}
                            </button>
                        </div>
                    )}
                </div>

                {/* Right: Actions (REPIC h-9 w-9 pattern) */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {/* Pin / Always on Top */}
                    <button
                        onClick={toggleAlwaysOnTop}
                        title={isAlwaysOnTop ? t('unpinWindow') : t('pinWindow')}
                        style={{
                            width: 36, height: 36, padding: 0, borderRadius: 8,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            border: 'none', cursor: 'pointer',
                            transition: 'background 0.15s',
                            background: isAlwaysOnTop
                                ? (isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)')
                                : 'transparent',
                            color: isAlwaysOnTop
                                ? (isDark ? '#fff' : '#1f2937')
                                : (isDark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.6)')
                        }}
                        onMouseEnter={e => { if (!isAlwaysOnTop) e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)'; }}
                        onMouseLeave={e => { if (!isAlwaysOnTop) e.currentTarget.style.background = 'transparent'; }}
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 17v5" />
                            <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                        </svg>
                    </button>

                    {/* Info Panel Toggle */}
                    <button
                        onClick={() => {
                            const hasContent = viewMode === 'theater'
                                ? !!theater.activeCourse
                                : !!currentVideo;
                            if (!hasContent && !showInfoPanel) {
                                setAlertModal({ message: t('noContentForInfo') });
                                return;
                            }
                            setShowInfoPanel(prev => !prev);
                        }}
                        title={t('toggleInfo')}
                        style={{
                            width: 36, height: 36, padding: 0, borderRadius: 8,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            border: 'none', cursor: 'pointer',
                            transition: 'background 0.15s',
                            background: showInfoPanel
                                ? (isDark ? 'rgba(59,130,246,0.2)' : 'rgba(91,142,201,0.15)')
                                : 'transparent',
                            color: showInfoPanel
                                ? theme.accent
                                : (isDark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.6)')
                        }}
                        onMouseEnter={e => { if (!showInfoPanel) e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)'; }}
                        onMouseLeave={e => { if (!showInfoPanel) e.currentTarget.style.background = 'transparent'; }}
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="12" r="10" />
                            <path d="M12 16v-4" /><path d="M12 8h.01" />
                        </svg>
                    </button>

                    {/* Sidebar toggle — viewer: position, theater: visibility */}
                    {((viewMode === 'viewer' && files.length > 0) || viewMode === 'theater') && (
                        <button
                            onClick={viewMode === 'theater'
                                ? () => setTheaterSidebarVisible(prev => !prev)
                                : toggleSidebarPosition}
                            title={viewMode === 'theater' ? t('courseFolder') : sidebarTitle}
                            style={{
                                width: 36, height: 36, padding: 0, borderRadius: 8,
                                display: 'flex', alignItems: 'center', justifyContent: 'center',
                                border: 'none', cursor: 'pointer',
                                transition: 'background 0.15s',
                                background: (viewMode === 'theater' && theaterSidebarVisible)
                                    ? (isDark ? 'rgba(59,130,246,0.2)' : 'rgba(91,142,201,0.15)')
                                    : 'transparent',
                                color: (viewMode === 'theater' && theaterSidebarVisible)
                                    ? theme.accent
                                    : (isDark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.6)')
                            }}
                            onMouseEnter={e => {
                                if (!(viewMode === 'theater' && theaterSidebarVisible))
                                    e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)';
                            }}
                            onMouseLeave={e => {
                                if (!(viewMode === 'theater' && theaterSidebarVisible))
                                    e.currentTarget.style.background = 'transparent';
                            }}
                        >
                            {viewMode === 'theater' ? (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <rect width="18" height="18" x="3" y="3" rx="2" />
                                    <path d="M9 3v18" />
                                </svg>
                            ) : (
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    {sidebarPosition === 'left' ? (
                                        <><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M3 15h18" /></>
                                    ) : (
                                        <><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M9 3v18" /></>
                                    )}
                                </svg>
                            )}
                        </button>
                    )}

                    <div style={{ width: 1, height: 24, margin: '0 2px', background: theme.borderSecondary }} />

                    {/* Settings dropdown */}
                    <div style={{ position: 'relative' }}>
                        <button
                            onClick={() => setShowSettingsMenu(prev => !prev)}
                            title={t('settings')}
                            style={{
                                width: 36, height: 36, padding: 0, borderRadius: 8,
                                display: 'flex', alignItems: 'center', justifyContent: 'center',
                                border: 'none', cursor: 'pointer',
                                transition: 'background 0.15s',
                                background: showSettingsMenu
                                    ? (isDark ? 'rgba(59,130,246,0.2)' : 'rgba(91,142,201,0.15)')
                                    : 'transparent',
                                color: showSettingsMenu
                                    ? theme.accent
                                    : (isDark ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.6)')
                            }}
                            onMouseEnter={e => { if (!showSettingsMenu) e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)'; }}
                            onMouseLeave={e => { if (!showSettingsMenu) e.currentTarget.style.background = 'transparent'; }}
                        >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                                <circle cx="12" cy="12" r="3" />
                            </svg>
                        </button>
                        {showSettingsMenu && createPortal(
                            <>
                                <div style={{ position: 'fixed', inset: 0, zIndex: 9999 }} onClick={() => setShowSettingsMenu(false)} />
                                <div
                                    onClick={e => e.stopPropagation()}
                                    style={{
                                        position: 'fixed', right: 12, top: 52, zIndex: 10000,
                                        width: 200, padding: '4px 0', borderRadius: 12,
                                        border: `1px solid ${theme.borderSecondary}`,
                                        background: theme.dialogBg,
                                        boxShadow: '0 8px 24px rgba(0,0,0,0.3)'
                                    }}
                                >
                                    <button
                                        onClick={() => { toggleTheme(); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        {isDark ? (
                                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <circle cx="12" cy="12" r="4" /><path d="M12 2v2" /><path d="M12 20v2" />
                                                <path d="m4.93 4.93 1.41 1.41" /><path d="m17.66 17.66 1.41 1.41" />
                                                <path d="M2 12h2" /><path d="M20 12h2" />
                                                <path d="m6.34 17.66-1.41 1.41" /><path d="m19.07 4.93-1.41 1.41" />
                                            </svg>
                                        ) : (
                                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
                                            </svg>
                                        )}
                                        <span>{isDark ? t('lightMode') : t('darkMode')}</span>
                                    </button>
                                    <button
                                        onClick={() => { setLang(lang === 'en' ? 'zh-TW' : 'en'); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <circle cx="12" cy="12" r="10" />
                                            <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
                                            <path d="M2 12h20" />
                                        </svg>
                                        <span>{t('changeLanguage')}</span>
                                        <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, color: theme.textTertiary }}>
                                            {lang === 'en' ? 'EN' : '中'}
                                        </span>
                                    </button>
                                    {/* Upload settings - only in local video mode */}
                                    {viewMode !== 'theater' && (
                                        <button
                                            onClick={() => { setShowUploadSettings(true); setShowSettingsMenu(false); }}
                                            style={{
                                                width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                                padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                                transition: 'background 0.1s'
                                            }}
                                            onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                        >
                                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                                <polyline points="17 8 12 3 7 8" />
                                                <line x1="12" y1="3" x2="12" y2="15" />
                                            </svg>
                                            <span>{t('uploadSettings')}</span>
                                        </button>
                                    )}
                                    {/* 鴨鴨家族：同一家的其他 app 一鍵安裝 */}
                                    <button
                                        onClick={() => { setShowFamily(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <rect x="3" y="3" width="7" height="7" rx="1.5" />
                                            <rect x="14" y="3" width="7" height="7" rx="1.5" />
                                            <rect x="3" y="14" width="7" height="7" rx="1.5" />
                                            <path d="M17.5 14v7M14 17.5h7" />
                                        </svg>
                                        <span>{t('familyMenu')}</span>
                                    </button>
                                    {/* 外掛：小功能用套件裝,不塞進核心 */}
                                    <button
                                        onClick={() => { setShowPlugins(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M12 2v4M12 18v4M4.9 4.9l2.9 2.9M16.2 16.2l2.9 2.9M2 12h4M18 12h4M4.9 19.1l2.9-2.9M16.2 7.8l2.9-2.9" />
                                            <circle cx="12" cy="12" r="3" />
                                        </svg>
                                        <span>{t('pluginsTitle')}</span>
                                    </button>
                                    {/* 匯出 PDF:逐字稿成冊 / 學習講義 */}
                                    <button
                                        onClick={() => { setShowStudyExport(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" />
                                            <path d="M14 2v5h5M9 13h6M9 17h4" />
                                        </svg>
                                        <span>{t('exportStudyTitle')}</span>
                                    </button>
                                    {/* 用手機/平板看這台電腦裡的片 */}
                                    <button
                                        onClick={() => { setShowShare(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <rect width="10" height="16" x="7" y="4" rx="2" />
                                            <path d="M11 20h2" />
                                        </svg>
                                        <span>{t('shareTitle')}</span>
                                    </button>
                                    <button
                                        onClick={() => { setShowSyncSettings(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M17.5 19a4.5 4.5 0 1 0-1.4-8.8A6 6 0 0 0 4.5 12a4 4 0 0 0 .5 7z" />
                                        </svg>
                                        <span>{t('syncTitle')}</span>
                                    </button>
                                    <div style={{ height: 1, margin: '4px 0', background: theme.border }} />
                                    <button
                                        onClick={() => { setShowAbout(true); setShowSettingsMenu(false); }}
                                        style={{
                                            width: '100%', display: 'flex', alignItems: 'center', gap: 12,
                                            padding: '8px 12px', fontSize: 13, color: theme.textSecondary,
                                            transition: 'background 0.1s'
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                            <circle cx="12" cy="12" r="10" />
                                            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                                            <path d="M12 17h.01" />
                                        </svg>
                                        <span>{t('about')}</span>
                                    </button>
                                </div>
                            </>,
                            document.body
                        )}
                    </div>
                </div>
            </div>

            {/* Main Content */}
            <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                {/* Inner container: flex direction changes based on sidebar position */}
                <div style={{
                    flex: 1, overflow: 'hidden', display: 'flex',
                    flexDirection: viewMode === 'viewer' && sidebarPosition === 'bottom' ? 'column' : 'row'
                }}>
                    {/* Video Thumbnail Bar - LEFT position only */}
                    {viewMode === 'viewer' && sidebarPosition === 'left' && files.length > 0 && (
                        <VideoThumbnailBar
                            files={files}
                            currentIndex={currentIndex}
                            onSelect={selectVideo}
                            position="left"
                        />
                    )}

                    {/* Theater Sidebar */}
                    {viewMode === 'theater' && !musicMinimized && (
                        <TheaterSidebar
                            folders={theater.folders}
                            selectedFolderId={theater.selectedFolderId}
                            onSelectFolder={theater.selectFolder}
                            onCreateFolder={theater.createFolder}
                            onRenameFolder={theater.renameFolder}
                            onDeleteFolder={theater.deleteFolder}
                            onExport={() => setShowExportDialog(true)}
                            onImport={handleImport}
                            isVisible={theaterSidebarVisible}
                        />
                    )}

                    {/* Inner row: Main + InfoPanel */}
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'row', minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
                    {/* Main Viewport */}
                    <main style={{ flex: 1, minWidth: 0, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
                        {viewMode === 'theater' ? (
                            <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
                                {/* Theater top bar: speed control + title */}
                                {theater.activeCourse && !showMusicPlayer && (
                                    <div style={{
                                        flexShrink: 0, height: 40,
                                        display: 'flex', alignItems: 'center',
                                        padding: '0 12px', gap: 12,
                                        background: theme.bgTertiary,
                                        borderBottom: `1px solid ${theme.border}`
                                    }}>
                                        <SpeedControl
                                            speed={theaterSpeed}
                                            presets={SPEED_PRESETS}
                                            onSelect={selectTheaterSpeed}
                                            compact
                                        />
                                        <span style={{ fontSize: 12, color: theme.textTertiary, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                            {theater.activeCourse.url}
                                        </span>
                                        <button
                                            className="btn btn-ghost"
                                            onClick={handleCloseCourse}
                                            style={{ padding: 4, fontSize: 12 }}
                                            title={t('close')}
                                        >
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                                <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                                            </svg>
                                        </button>
                                    </div>
                                )}

                                {(theater.activeCourse && !showMusicPlayer) ? (
                                    theater.activeCourse.platform === 'youtube' && !webPlayback ? (
                                        <YouTubePlayer
                                            url={theater.activeCourse.url}
                                            playbackRate={theaterSpeed}
                                            startAt={theaterStartAt}
                                            onVideoDetected={handleTheaterDurationDetected}
                                            onVideoState={handleTheaterVideoState}
                                            className="flex-1 min-h-0"
                                            musicMode={!!theater.selectedFolder?.musicMode}
                                            cover={theater.selectedFolder?.cover || null}
                                            title={/^https?:\/\//i.test(theater.activeCourse.title || '') ? '' : (theater.activeCourse.title || '')}
                                            trackLabel={`${theater.activeCourses.findIndex(c => c.id === theater.activeCourseId) + 1} / ${theater.activeCourses.length}`}
                                            onEnded={theater.selectedFolder?.musicMode ? playNextCourse : undefined}
                                            onTitle={handleTheaterTitle}
                                            onNext={playNextCourse}
                                            onPrev={playPrevCourse}
                                            onPlaybackRateChange={selectTheaterSpeed}
                                            loop={loopMode === 'one'}
                                            loopMode={loopMode}
                                            onCycleLoop={cycleLoop}
                                        />
                                    ) : (
                                        <CourseWebview
                                            url={theater.activeCourse.url}
                                            platform={theater.activeCourse.platform}
                                            playbackRate={theaterSpeed}
                                            startAt={theaterStartAt}
                                            clickPath={theater.activeCourse.clickPath || []}
                                            onVideoDetected={handleWebviewVideoDetected}
                                            onVideoState={handleTheaterVideoState}
                                            onThumbnailCaptured={handleThumbnailCaptured}
                                            onPlaybackRateChange={selectTheaterSpeed}
                                            playlist={theater.activeCourses}
                                            currentCourseId={theater.activeCourseId}
                                            onPlaylistSelect={theater.openCourse}
                                            className="flex-1 min-h-0"
                                        />
                                    )
                                ) : theater.selectedFolder && theater.activeCourses.length > 0 ? (
                                    /* Course thumbnail grid with toolbar */
                                    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}>
                                        {/* Toolbar */}
                                        <div style={{
                                            padding: '8px 16px',
                                            borderBottom: `1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'}`,
                                            display: 'flex', alignItems: 'center', gap: 8
                                        }}>
                                            <span style={{
                                                fontSize: 12, color: isDark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.5)'
                                            }}>
                                                {theaterVisibleCourses.length}{theaterSearch.trim() ? ` / ${theater.activeCourses.length}` : ''} {t('items') || '個項目'}
                                            </span>
                                            {/* Search box — filters the current folder by title / url */}
                                            <TheaterSearchBox initialValue={theaterSearch} onSearch={setTheaterSearch} />
                                            <div style={{ flex: 1 }} />
                                            {/* Grid / List view toggle (list = sortable / reorderable) */}
                                            <button
                                                onClick={() => { const v = theaterView === 'list' ? 'grid' : 'list'; setTheaterView(v); localStorage.setItem('revid-theater-view', v); }}
                                                title={theaterView === 'list' ? t('switchToGrid') : t('listView')}
                                                style={{
                                                    padding: '6px 12px', borderRadius: 6,
                                                    background: theaterView === 'list' ? theme.accent : (isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)'),
                                                    color: theaterView === 'list' ? '#fff' : (isDark ? '#fff' : '#1f2937'),
                                                    fontSize: 12, border: 'none', cursor: 'pointer',
                                                    display: 'flex', alignItems: 'center', gap: 6
                                                }}
                                            >
                                                {theaterView === 'list' ? (
                                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /></svg>
                                                ) : (
                                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" /></svg>
                                                )}
                                                {theaterView === 'list' ? (t('gridView') || 'Grid') : (t('listView') || 'List')}
                                            </button>
                                            <button
                                                onClick={() => setShowBatchRenameDialog(true)}
                                                style={{
                                                    padding: '6px 12px', borderRadius: 6,
                                                    background: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)',
                                                    color: isDark ? '#fff' : '#1f2937',
                                                    fontSize: 12, border: 'none', cursor: 'pointer',
                                                    display: 'flex', alignItems: 'center', gap: 6
                                                }}
                                            >
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                    <line x1="8" y1="6" x2="21" y2="6" />
                                                    <line x1="8" y1="12" x2="21" y2="12" />
                                                    <line x1="8" y1="18" x2="21" y2="18" />
                                                    <line x1="3" y1="6" x2="3.01" y2="6" />
                                                    <line x1="3" y1="12" x2="3.01" y2="12" />
                                                    <line x1="3" y1="18" x2="3.01" y2="18" />
                                                </svg>
                                                {t('courseList') || '課程列表'}
                                            </button>
                                            <button
                                                onClick={() => setShowBatchRenameDialog(true)}
                                                style={{
                                                    padding: '6px 12px', borderRadius: 6,
                                                    background: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)',
                                                    color: isDark ? '#fff' : '#1f2937',
                                                    fontSize: 12, border: 'none', cursor: 'pointer',
                                                    display: 'flex', alignItems: 'center', gap: 6
                                                }}
                                            >
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>
                                                </svg>
                                                {t('batchRename') || '批次命名'}
                                            </button>
                                        </div>
                                        {theaterVisibleCourses.length === 0 ? (
                                          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, color: isDark ? 'rgba(255,255,255,0.4)' : 'rgba(0,0,0,0.4)' }}>
                                            {t('noResults') || '沒有符合的項目'}
                                          </div>
                                        ) : theaterView === 'list' ? (
                                          /* Detailed list — drag rows to reorder; drop a URL to add */
                                          <div
                                            onDragOver={(e) => { e.preventDefault(); if (!dragCourseId && !dragOverGrid) setDragOverGrid(true); }}
                                            onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOverGrid(false); }}
                                            onDrop={(e) => { e.preventDefault(); setDragOverGrid(false); if (dragCourseId) { theater.moveCourse(theater.selectedFolderId, dragCourseId, null); setDragCourseId(null); } else { handleDropUrls(e); } }}
                                            style={{ flex: 1, overflowY: 'auto', padding: '6px 0', outline: dragOverGrid ? '2px dashed #6366f1' : 'none', outlineOffset: -8 }}
                                          >
                                            {theaterVisibleCourses.map((course, idx) => {
                                              const isCur = theater.activeCourseId === course.id;
                                              const label = /^https?:\/\//i.test(course.title || '') ? course.url : (course.title || course.url);
                                              return (
                                                <div
                                                  key={course.id}
                                                  draggable
                                                  onDragStart={(e) => { setDragCourseId(course.id); e.dataTransfer.effectAllowed = 'move'; }}
                                                  onDragEnd={() => setDragCourseId(null)}
                                                  onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
                                                  onDrop={(e) => { e.preventDefault(); e.stopPropagation(); if (dragCourseId) { theater.moveCourse(theater.selectedFolderId, dragCourseId, course.id); setDragCourseId(null); } else { handleDropUrls(e); } }}
                                                  onClick={() => theater.openCourse(course.id)}
                                                  onContextMenu={(e) => { e.preventDefault(); setCourseContextMenu({ courseId: course.id, x: e.clientX, y: e.clientY }); }}
                                                  style={{
                                                    display: 'flex', alignItems: 'center', gap: 12, padding: '7px 16px',
                                                    cursor: 'pointer', borderBottom: `1px solid ${isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)'}`,
                                                    background: isCur ? (isDark ? 'rgba(99,102,241,0.18)' : 'rgba(99,102,241,0.12)') : 'transparent',
                                                    opacity: dragCourseId === course.id ? 0.4 : 1
                                                  }}
                                                  onMouseEnter={e => { if (!isCur) e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)'; }}
                                                  onMouseLeave={e => { if (!isCur) e.currentTarget.style.background = 'transparent'; }}
                                                >
                                                  <svg width="13" height="13" viewBox="0 0 24 24" fill={isDark ? 'rgba(255,255,255,0.3)' : 'rgba(0,0,0,0.3)'} style={{ cursor: 'grab', flexShrink: 0 }}><circle cx="9" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>
                                                  <span style={{ width: 22, textAlign: 'right', fontSize: 12, color: isDark ? 'rgba(255,255,255,0.35)' : 'rgba(0,0,0,0.35)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{idx + 1}</span>
                                                  <div style={{ width: 52, height: 30, borderRadius: 4, overflow: 'hidden', flexShrink: 0, background: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)' }}>
                                                    {course.thumbnail && <img src={course.thumbnail} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
                                                  </div>
                                                  <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: isCur ? theme.accent : (isDark ? '#fff' : '#1f2937'), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                                                </div>
                                              );
                                            })}
                                          </div>
                                        ) : (
                                        <div
                                            onDragOver={(e) => { e.preventDefault(); if (!dragOverGrid) setDragOverGrid(true); }}
                                            onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOverGrid(false); }}
                                            onDrop={handleDropUrls}
                                            style={{
                                            flex: 1, overflowY: 'auto', padding: 16,
                                            display: 'grid',
                                            gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                                            gridAutoRows: 'min-content',
                                            gap: 16, alignContent: 'start',
                                            outline: dragOverGrid ? '2px dashed #6366f1' : 'none',
                                            outlineOffset: -8,
                                            background: dragOverGrid ? 'rgba(99,102,241,0.06)' : undefined
                                        }}>
                                        {theaterVisibleCourses.map(course => {
                                            const progress = course.progress?.duration > 0
                                                ? Math.round((course.progress.lastPosition / course.progress.duration) * 100)
                                                : 0;
                                            const isRenaming = renamingCourseId === course.id;
                                            return (
                                                <div
                                                    key={course.id}
                                                    onClick={() => !isRenaming && theater.openCourse(course.id)}
                                                    onContextMenu={(e) => {
                                                        e.preventDefault();
                                                        setCourseContextMenu({ courseId: course.id, x: e.clientX, y: e.clientY });
                                                    }}
                                                    style={{
                                                        cursor: 'pointer', borderRadius: 8,
                                                        background: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.02)',
                                                        border: `1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'}`,
                                                        overflow: 'hidden',
                                                        transition: 'transform 0.15s, box-shadow 0.15s'
                                                    }}
                                                    onMouseEnter={e => {
                                                        e.currentTarget.style.transform = 'translateY(-2px)';
                                                        e.currentTarget.style.boxShadow = '0 4px 12px rgba(0,0,0,0.15)';
                                                    }}
                                                    onMouseLeave={e => {
                                                        e.currentTarget.style.transform = 'translateY(0)';
                                                        e.currentTarget.style.boxShadow = 'none';
                                                    }}
                                                >
                                                    {/* Thumbnail - use padding trick for reliable aspect ratio */}
                                                    <div style={{
                                                        width: '100%',
                                                        position: 'relative',
                                                        paddingTop: '56.25%', /* 9/16 = 0.5625 = 56.25% for 16:9 */
                                                        background: isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)',
                                                        overflow: 'hidden'
                                                    }}>
                                                    <div style={{
                                                        position: 'absolute',
                                                        top: 0, left: 0, right: 0, bottom: 0,
                                                        display: 'flex', alignItems: 'center', justifyContent: 'center'
                                                    }}>
                                                        {course.thumbnail ? (
                                                            <img
                                                                src={course.thumbnail}
                                                                alt=""
                                                                style={{
                                                                    width: '100%', height: '100%', objectFit: 'cover'
                                                                }}
                                                                onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                                            />
                                                        ) : (
                                                            <div style={{
                                                                width: '100%', height: '100%',
                                                                display: 'flex', alignItems: 'center', justifyContent: 'center'
                                                            }}>
                                                                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke={isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)'} strokeWidth="1.5">
                                                                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                                                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                                                </svg>
                                                            </div>
                                                        )}
                                                        {/* Progress bar overlay */}
                                                        {progress > 0 && (
                                                            <div style={{
                                                                position: 'absolute', bottom: 0, left: 0, right: 0,
                                                                height: 4, background: 'rgba(0,0,0,0.4)'
                                                            }}>
                                                                <div style={{
                                                                    height: '100%', background: theme.accent,
                                                                    width: `${Math.min(100, progress)}%`
                                                                }} />
                                                            </div>
                                                        )}
                                                    </div>
                                                    </div>
                                                    {/* Title */}
                                                    <div style={{ padding: '8px 10px' }}>
                                                        {isRenaming ? (
                                                            <input
                                                                autoFocus
                                                                defaultValue={course.title}
                                                                onClick={(e) => e.stopPropagation()}
                                                                onBlur={(e) => {
                                                                    const newTitle = e.target.value.trim();
                                                                    if (newTitle && newTitle !== course.title) {
                                                                        theater.renameCourse(theater.selectedFolderId, course.id, newTitle);
                                                                    }
                                                                    setRenamingCourseId(null);
                                                                }}
                                                                onKeyDown={(e) => {
                                                                    if (e.key === 'Enter') {
                                                                        e.target.blur();
                                                                    } else if (e.key === 'Escape') {
                                                                        setRenamingCourseId(null);
                                                                    }
                                                                }}
                                                                style={{
                                                                    width: '100%', padding: '2px 4px',
                                                                    fontSize: 13, fontWeight: 500,
                                                                    background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.05)',
                                                                    border: `1px solid ${theme.accent}`,
                                                                    borderRadius: 4, outline: 'none',
                                                                    color: isDark ? '#fff' : '#1f2937',
                                                                }}
                                                            />
                                                        ) : (
                                                            <p
                                                                onDoubleClick={(e) => {
                                                                    e.stopPropagation();
                                                                    setRenamingCourseId(course.id);
                                                                }}
                                                                style={{
                                                                    fontSize: 13, fontWeight: 500,
                                                                    color: isDark ? '#fff' : '#1f2937',
                                                                    overflow: 'hidden', textOverflow: 'ellipsis',
                                                                    whiteSpace: 'nowrap'
                                                                }}
                                                            >
                                                                {course.title}
                                                            </p>
                                                        )}
                                                    </div>
                                                </div>
                                            );
                                        })}
                                        </div>
                                        )}
                                    </div>
                                ) : theater.selectedFolder ? (
                                    /* Empty folder - show input to add URLs (also a drop target) */
                                    <div
                                        onDragOver={(e) => { e.preventDefault(); if (!dragOverGrid) setDragOverGrid(true); }}
                                        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOverGrid(false); }}
                                        onDrop={handleDropUrls}
                                        style={{
                                        width: '100%', height: '100%',
                                        display: 'flex', flexDirection: 'column',
                                        alignItems: 'center', justifyContent: 'center',
                                        padding: 32,
                                        outline: dragOverGrid ? '2px dashed #6366f1' : 'none',
                                        outlineOffset: -12,
                                        background: dragOverGrid ? 'rgba(99,102,241,0.05)' : undefined
                                    }}>
                                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ color: theme.textTertiary, marginBottom: 16 }}>
                                            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                                            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                                        </svg>
                                        <p style={{ fontSize: 16, color: theme.textTertiary, marginBottom: 8 }}>
                                            {t('emptyAlbum')}
                                        </p>
                                        <p style={{ fontSize: 13, color: theme.textTertiary, marginBottom: 16 }}>
                                            {t('emptyAlbumHint')}
                                        </p>
                                        <input
                                            type="text"
                                            placeholder={t('pasteVideoUrl')}
                                            onKeyDown={(e) => {
                                                if (e.key === 'Enter' && e.target.value.trim()) {
                                                    const url = e.target.value.trim();
                                                    const detected = detectPlatform(url);
                                                    handleAddCourse({ url, title: url, platform: detected.id });
                                                    e.target.value = '';
                                                }
                                            }}
                                            style={{
                                                width: '100%', maxWidth: 400, padding: '12px 16px',
                                                fontSize: 14, borderRadius: 10,
                                                background: isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)',
                                                border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}`,
                                                color: isDark ? '#fff' : '#1f2937',
                                                outline: 'none', transition: 'border-color 0.15s'
                                            }}
                                            onFocus={e => e.currentTarget.style.borderColor = isDark ? 'rgba(59,130,246,0.5)' : 'rgba(91,142,201,0.5)'}
                                            onBlur={e => e.currentTarget.style.borderColor = isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}
                                        />
                                        <p style={{ fontSize: 12, marginTop: 8, color: theme.textTertiary }}>
                                            {t('pasteOrEnter')}
                                        </p>
                                    </div>
                                ) : (
                                    /* No folder selected */
                                    <div style={{
                                        width: '100%', height: '100%',
                                        display: 'flex', flexDirection: 'column',
                                        alignItems: 'center', justifyContent: 'center'
                                    }}>
                                        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ color: theme.textTertiary, marginBottom: 16 }}>
                                            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                                        </svg>
                                        <p style={{ fontSize: 16, color: theme.textTertiary, marginBottom: 8 }}>
                                            {t('selectOrCreateAlbum')}
                                        </p>
                                    </div>
                                )}

                            </div>
                        ) : viewMode === 'show' ? (
                            // Before the empty check: a show folder holds
                            // seasons, not videos, so it looks empty here.
                            <ShowBrowser folder={currentPath} onOpenEpisode={openEpisode} />
                        ) : files.length === 0 ? (
                            <div style={{
                                width: '100%', height: '100%',
                                display: 'flex', flexDirection: 'column',
                                alignItems: 'center', justifyContent: 'center'
                            }}>
                                <div style={{
                                    width: 80, height: 80, borderRadius: 16,
                                    background: 'rgba(255,255,255,0.05)',
                                    border: '1px solid rgba(255,255,255,0.1)',
                                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                                    marginBottom: 24
                                }}>
                                    <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ color: 'rgba(255,255,255,0.3)' }}>
                                        <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18" />
                                        <polygon points="10 8 16 12 10 16 10 8" />
                                    </svg>
                                </div>
                                <p style={{ fontSize: 20, fontWeight: 500, color: theme.textTertiary }}>
                                    {t('openFolderToBrowse')}
                                </p>
                                <p style={{ fontSize: 14, marginTop: 8, color: theme.textTertiary }}>
                                    {t('supportsFormats')}
                                </p>
                                <button
                                    className="btn btn-ghost"
                                    onClick={handleOpenFolder}
                                    style={{ marginTop: 24, padding: '10px 24px', fontSize: 15, color: theme.textSecondary }}
                                >
                                    {t('openFolder')}
                                </button>
                            </div>
                        ) : viewMode === 'grid' ? (
                            <VideoThumbnailGrid
                                files={gridFiles}
                                currentIndex={gridFiles.indexOf(currentVideo)}
                                onSelectVideo={handleSelectVideoFromGrid}
                                size={gridSize}
                                isPinned={isPinned}
                                onTogglePin={togglePin}
                            />
                        ) : viewMode === 'viewer' && videoSrc ? (
                            // The viewer is unmounted while the editor is open
                            // (Plyr's global shortcuts/playback must not run
                            // behind the overlay), while the current file is
                            // being replaced on disk, and while batch cut may
                            // be rewriting files — open handles block renames.
                            (isEditing || batchCutCtx || (exportJob?.status === 'running' && exportJob.replacingPath === currentVideo))
                                ? (
                                    <div style={{
                                        width: '100%', height: '100%', background: '#000',
                                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                                        color: 'rgba(255,255,255,0.4)', fontSize: 13
                                    }}>
                                        {!isEditing && t('viewerUpdating')}
                                    </div>
                                )
                                : (
                                    <VideoViewer
                                        key={viewerKey}
                                        src={videoSrc}
                                        // Null while streaming: the viewer
                                        // reads this to switch off everything
                                        // that needs a file behind it.
                                        videoPath={remoteUrl ? null : currentVideo}
                                        timeRef={viewerTimeRef}
                                        onExportStudy={() => setShowStudyExport(true)}
                                        files={remoteUrl ? [] : gridFiles}
                                        currentIndex={remoteUrl ? -1 : gridFiles.indexOf(currentVideo)}
                                        onSelectVideo={handleSelectVideoFromGrid}
                                        onRightPanelWidth={setRightPanelWidth}
                                        seekRequest={seekRequest}
                                    />
                                )
                        ) : null}

                        {/* Floating music player — single persistent YT instance.
                            Full: covers the content as an album view. Minimized:
                            a small bottom-right bar so you can browse while it plays. */}
                        {viewMode === 'theater' && theater.activeCourse && showMusicPlayer && (
                            <div style={{ position: 'absolute', inset: 0, zIndex: 30, background: '#0a0a0c', display: 'flex' }}>
                                <div style={{ flex: 1, minWidth: 0, position: 'relative', display: 'flex' }}>
                                {!musicMinimized && !showMusicPlaylist && (
                                    <button
                                        onClick={toggleMusicPlaylist}
                                        title={t('showPlaylist')}
                                        style={{
                                            position: 'absolute', top: 14, left: 14, zIndex: 40,
                                            height: 36, padding: '0 12px', borderRadius: 18, border: 'none', cursor: 'pointer',
                                            background: 'rgba(255,255,255,0.1)', color: 'rgba(255,255,255,0.85)',
                                            display: 'flex', alignItems: 'center', gap: 6, fontSize: 13
                                        }}
                                    >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M3 6h13M3 12h13M3 18h9" /><circle cx="19" cy="17" r="2" /><path d="M21 17V8" /></svg>
                                        {t('musicPlaylist')}
                                    </button>
                                )}
                                <YouTubePlayer
                                    url={theater.activeCourse.url}
                                    playbackRate={theaterSpeed}
                                    startAt={theaterStartAt}
                                    onVideoDetected={handleTheaterDurationDetected}
                                    onVideoState={handleTheaterVideoState}
                                    className="w-full h-full"
                                    musicMode
                                    minimized={musicMinimized}
                                    onToggleMinimize={toggleMusicMini}
                                    onClose={handleCloseCourse}
                                    cover={theater.selectedFolder?.cover || null}
                                    title={/^https?:\/\//i.test(theater.activeCourse.title || '') ? '' : (theater.activeCourse.title || '')}
                                    trackLabel={`${theater.activeCourses.findIndex(c => c.id === theater.activeCourseId) + 1} / ${theater.activeCourses.length}`}
                                    onEnded={handleMusicEnded}
                                    onTitle={handleTheaterTitle}
                                    onNext={playNextCourse}
                                    onPrev={playPrevCourse}
                                    onPlaybackRateChange={selectTheaterSpeed}
                                    loop={loopMode === 'one'}
                                    loopMode={loopMode}
                                    onCycleLoop={cycleLoop}
                                />
                                </div>
                                {!musicMinimized && showMusicPlaylist && (
                                    <MusicPlaylist
                                        courses={theater.activeCourses}
                                        currentId={theater.activeCourseId}
                                        folderName={theater.selectedFolder?.name}
                                        onSelect={theater.openCourse}
                                        onHide={toggleMusicPlaylist}
                                    />
                                )}
                            </div>
                        )}
                    </main>

                    {/* Info Panel */}
                    <InfoPanel
                        isVisible={showInfoPanel && !musicMinimized}
                        mode={viewMode === 'theater' ? 'theater' : 'local'}
                        metadata={
                            viewMode === 'theater' && theater.activeCourse
                                ? {
                                    title: theater.activeCourse.title,
                                    url: theater.activeCourse.url,
                                    platform: theater.activeCourse.platform,
                                    progress: theater.activeCourse.progress,
                                }
                                : currentVideo
                                    ? {
                                        filePath: currentVideo,
                                        duration: getCachedMetadata(videoSrc)?.duration || 0,
                                        index: currentIndex,
                                        total: files.length,
                                    }
                                    : null
                        }
                    />
                    </div>

                    {/* Video Thumbnail Bar - BOTTOM position only */}
                    {viewMode === 'viewer' && sidebarPosition === 'bottom' && files.length > 0 && (
                        <VideoThumbnailBar
                            files={files}
                            currentIndex={currentIndex}
                            onSelect={selectVideo}
                            position="bottom"
                        />
                    )}
                </div>

            </div>

            {/* Editor overlay — starts below the 32px custom titlebar so the
                frameless window can still be dragged/resized/minimized while
                editing (inset: 0 would swallow the drag region and buttons). */}
            {isEditing && videoSrc && (
                <div style={{ position: 'fixed', top: 32, left: 0, right: 0, bottom: 0, zIndex: 200, background: theme.bg }}>
                    <Suspense fallback={
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: 'rgba(255,255,255,0.5)' }}>
                            Loading editor...
                        </div>
                    }>
                        <VideoEditor
                            videoSrc={videoSrc}
                            videoPath={currentVideo}
                            timeRef={viewerTimeRef}
                            onCancel={() => setIsEditing(false)}
                            onExport={handleEditorExport}
                            onBatchCut={handleOpenBatchCut}
                            exportBusy={exportJob?.status === 'running'}
                        />
                    </Suspense>
                </div>
            )}

            {/* Batch cut dialog */}
            {batchCutCtx && (
                <BatchCutDialog
                    files={gridFiles}
                    template={batchCutCtx}
                    onClose={handleBatchCutClose}
                />
            )}

            {showSearch && currentPath && (
                <TranscriptSearch
                    folder={currentPath}
                    onPick={jumpToHit}
                    onClose={() => setShowSearch(false)}
                />
            )}

            <UpdateReadyNotice />

            {/* Background export progress toast (bottom-right) */}
            {exportJob && (
                <div style={{
                    position: 'fixed', right: 16 + rightPanelWidth, bottom: 16, zIndex: 400,
                    width: 300, padding: '12px 14px',
                    background: theme.dialogBg, border: `1px solid ${theme.border}`,
                    borderRadius: 10, boxShadow: '0 8px 30px rgba(0,0,0,0.35)'
                }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{
                            flex: 1, fontSize: 12, color: theme.textSecondary,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                        }}>
                            {exportJob.status === 'running' && `${t('editorEncoding')} ${exportJob.pct}% — ${exportJob.label}`}
                            {exportJob.status === 'done' && `${t('exportSuccess')} — ${exportJob.label}`}
                            {exportJob.status === 'error' && `${t('exportFailed')} — ${exportJob.label}`}
                        </span>
                        <button
                            title={exportJob.status === 'running' ? t('cancel') : undefined}
                            onClick={() => {
                                if (exportJob.status === 'running') getElectronAPI()?.cancelFfmpeg?.('editor-export');
                                else setExportJob(null);
                            }}
                            style={{ color: theme.textTertiary, fontSize: 14, padding: '0 4px' }}
                        >
                            {'✕'}
                        </button>
                    </div>
                    {exportJob.status === 'running' && (
                        <div style={{
                            marginTop: 8, height: 6, borderRadius: 999,
                            background: theme.inputBg, overflow: 'hidden'
                        }}>
                            <div style={{
                                height: '100%', width: `${exportJob.pct}%`,
                                background: theme.accent, transition: 'width 0.3s'
                            }} />
                        </div>
                    )}
                    {exportJob.status === 'error' && (
                        <div style={{ marginTop: 6, fontSize: 11, color: theme.error }}>
                            {exportJob.error}
                        </div>
                    )}
                </div>
            )}

            {/* Screenshot dialog */}
            {showScreenshots && currentVideo && (
                <ScreenshotDialog
                    videoPath={currentVideo}
                    videoDuration={videoDuration}
                    onClose={() => setShowScreenshots(false)}
                />
            )}

            {/* GIF dialog */}
            {showGif && currentVideo && (
                <GifDialog
                    videoPath={currentVideo}
                    videoDuration={videoDuration}
                    onClose={() => setShowGif(false)}
                />
            )}

            {/* Batch crop dialog */}
            {showBatchCrop && (
                <BatchCropDialog
                    files={files}
                    currentVideo={currentVideo}
                    onClose={() => setShowBatchCrop(false)}
                />
            )}

            {/* Compress dialog */}
            {showCompress && currentVideo && (
                <CompressDialog
                    videoPath={currentVideo}
                    videoDuration={videoDuration}
                    onClose={() => setShowCompress(false)}
                />
            )}

            {/* Audio dialog */}
            {showAudio && currentVideo && (
                <AudioDialog
                    videoPath={currentVideo}
                    videoDuration={videoDuration}
                    onClose={() => setShowAudio(false)}
                />
            )}

            {/* Speed dialog */}
            {showSpeed && currentVideo && (
                <SpeedDialog
                    videoPath={currentVideo}
                    videoDuration={videoDuration}
                    onClose={() => setShowSpeed(false)}
                />
            )}

            {/* Batch rename dialog */}
            {showBatchRename && files.length > 0 && (
                <BatchRenameDialog
                    files={files}
                    onClose={() => setShowBatchRename(false)}
                    onComplete={() => loadFolder(currentPath)}
                />
            )}

            {/* Concat dialog */}
            {showConcat && files.length > 1 && (
                <ConcatDialog
                    files={files}
                    onClose={() => setShowConcat(false)}
                />
            )}

            {/* Cloud sync settings */}
            <FamilyDialog isOpen={showFamily} onClose={() => setShowFamily(false)} />

            {showPlugins && <PluginsDialog onClose={() => setShowPlugins(false)} />}

            {showShare && (
                <ShareDialog folder={currentPath} onClose={() => setShowShare(false)} />
            )}

            {showStudyExport && (
                <StudyExportDialog
                    files={gridFiles}
                    currentVideo={currentVideo}
                    onClose={() => setShowStudyExport(false)}
                />
            )}
            <SyncSettingsDialog
                isOpen={showSyncSettings}
                onClose={() => setShowSyncSettings(false)}
                sync={theaterSync}
            />

            {/* Add Course dialog (theater) */}
            <AddCourseDialog
                isOpen={showAddCourseDialog}
                onClose={() => setShowAddCourseDialog(false)}
                onAdd={handleAddCourse}
            />

            {/* Batch Rename dialog (theater) */}
            <BatchRenameCourseDialog
                isOpen={showBatchRenameDialog}
                onClose={() => setShowBatchRenameDialog(false)}
                courses={theater.activeCourses}
                onRename={(courseId, newTitle) => {
                    theater.renameCourse(theater.selectedFolderId, courseId, newTitle);
                }}
            />

            {/* Course List Panel (sliding from right) */}
            {showCourseListPanel && createPortal(
                <>
                    {/* Backdrop */}
                    <div
                        style={{
                            position: 'fixed', inset: 0, zIndex: 999,
                            background: 'rgba(0,0,0,0.3)',
                            backdropFilter: 'blur(2px)'
                        }}
                        onClick={() => setShowCourseListPanel(false)}
                    />
                    {/* Panel */}
                    <div
                        style={{
                            position: 'fixed', top: 0, right: 0, bottom: 0,
                            width: 360, maxWidth: '85vw',
                            zIndex: 1000,
                            background: isDark ? '#1a1a1a' : '#fff',
                            boxShadow: '-4px 0 24px rgba(0,0,0,0.2)',
                            display: 'flex', flexDirection: 'column',
                            animation: 'slideInRight 0.2s ease-out'
                        }}
                    >
                        {/* Header */}
                        <div style={{
                            padding: '16px 20px',
                            borderBottom: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}`,
                            display: 'flex', alignItems: 'center', gap: 12
                        }}>
                            <div style={{ flex: 1 }}>
                                <div style={{
                                    fontSize: 15, fontWeight: 600,
                                    color: isDark ? '#fff' : '#1f2937'
                                }}>
                                    {theater.selectedFolder?.name || t('courseList') || '課程列表'}
                                </div>
                                <div style={{
                                    fontSize: 12, color: isDark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.5)',
                                    marginTop: 2
                                }}>
                                    {theaterVisibleCourses.length}{theaterSearch.trim() ? ` / ${theater.activeCourses.length}` : ''} {t('items') || '個項目'}
                                </div>
                            </div>
                            <button
                                onClick={() => setShowCourseListPanel(false)}
                                style={{
                                    padding: 8, borderRadius: 8, border: 'none',
                                    background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.05)',
                                    color: isDark ? '#fff' : '#1f2937',
                                    cursor: 'pointer', display: 'flex'
                                }}
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                    <line x1="18" y1="6" x2="6" y2="18" />
                                    <line x1="6" y1="6" x2="18" y2="18" />
                                </svg>
                            </button>
                        </div>
                        {/* Search box */}
                        <div style={{ padding: '10px 16px', borderBottom: `1px solid ${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)'}` }}>
                            <TheaterSearchBox initialValue={theaterSearch} onSearch={setTheaterSearch} size="md" autoFocus />
                        </div>
                        {/* Course List */}
                        <div style={{ flex: 1, overflowY: 'auto' }}>
                            {theaterVisibleCourses.length === 0 && (
                                <div style={{ padding: '24px 16px', textAlign: 'center', fontSize: 13, color: isDark ? 'rgba(255,255,255,0.4)' : 'rgba(0,0,0,0.4)' }}>
                                    {t('noResults') || '沒有符合的項目'}
                                </div>
                            )}
                            {theaterVisibleCourses.map((course, idx) => {
                                const progress = course.progress?.duration > 0
                                    ? Math.round((course.progress.lastPosition / course.progress.duration) * 100)
                                    : 0;
                                return (
                                    <div
                                        key={course.id}
                                        onClick={() => {
                                            theater.openCourse(course.id);
                                            setShowCourseListPanel(false);
                                        }}
                                        style={{
                                            padding: '12px 20px',
                                            borderBottom: `1px solid ${isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)'}`,
                                            cursor: 'pointer',
                                            display: 'flex', alignItems: 'center', gap: 12,
                                            background: theater.activeCourseId === course.id
                                                ? (isDark ? 'rgba(59,130,246,0.15)' : 'rgba(59,130,246,0.1)')
                                                : 'transparent',
                                            transition: 'background 0.15s'
                                        }}
                                        onMouseEnter={e => {
                                            if (theater.activeCourseId !== course.id) {
                                                e.currentTarget.style.background = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.03)';
                                            }
                                        }}
                                        onMouseLeave={e => {
                                            if (theater.activeCourseId !== course.id) {
                                                e.currentTarget.style.background = 'transparent';
                                            }
                                        }}
                                    >
                                        {/* Index */}
                                        <span style={{
                                            fontSize: 12, fontWeight: 500,
                                            color: isDark ? 'rgba(255,255,255,0.3)' : 'rgba(0,0,0,0.3)',
                                            minWidth: 24
                                        }}>
                                            {idx + 1}
                                        </span>
                                        {/* Title and progress */}
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{
                                                fontSize: 13, fontWeight: 500,
                                                color: theater.activeCourseId === course.id
                                                    ? theme.accent
                                                    : (isDark ? '#fff' : '#1f2937'),
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap'
                                            }}>
                                                {course.title}
                                            </div>
                                            {progress > 0 && (
                                                <div style={{
                                                    marginTop: 4, height: 3, borderRadius: 2,
                                                    background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
                                                    overflow: 'hidden'
                                                }}>
                                                    <div style={{
                                                        height: '100%', borderRadius: 2,
                                                        background: progress >= 90 ? '#22c55e' : theme.accent,
                                                        width: `${progress}%`
                                                    }} />
                                                </div>
                                            )}
                                        </div>
                                        {/* Progress percent */}
                                        {progress > 0 && (
                                            <span style={{
                                                fontSize: 11,
                                                color: progress >= 90
                                                    ? '#22c55e'
                                                    : (isDark ? 'rgba(255,255,255,0.4)' : 'rgba(0,0,0,0.4)')
                                            }}>
                                                {progress}%
                                            </span>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                    <style>{`
                        @keyframes slideInRight {
                            from { transform: translateX(100%); }
                            to { transform: translateX(0); }
                        }
                    `}</style>
                </>,
                document.body
            )}

            {/* Paste a link */}
            {showPlayUrlDialog && (
                <PlayUrlDialog
                    onClose={() => setShowPlayUrlDialog(false)}
                    onPlay={openAnyUrl}
                    onDownload={(url) => {
                        window.electronAPI?.downloadVideo?.(url, downloadNameFor(url));
                    }}
                />
            )}

            {/* Export dialog (theater) */}
            <ExportDialog
                isOpen={showExportDialog}
                onClose={() => setShowExportDialog(false)}
                activeCourse={theater.activeCourse}
                selectedFolder={theater.selectedFolder}
                folders={theater.folders}
            />

            {/* Upload settings */}
            <UploadSettings
                isOpen={showUploadSettings}
                onClose={() => setShowUploadSettings(false)}
            />

            {/* Upload dialog */}
            <UploadDialog
                isOpen={showUploadDialog}
                onClose={() => setShowUploadDialog(false)}
                selectedFolderId={theater.selectedFolderId}
                onAddCourse={handleAddCourse}
            />

            {/* About dialog */}
            {showAbout && (
                <div
                    style={{
                        position: 'fixed', inset: 0, zIndex: 200,
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)'
                    }}
                    onClick={() => setShowAbout(false)}
                >
                    <div
                        style={{
                            maxWidth: 360, width: '100%', margin: '0 16px',
                            padding: 32, borderRadius: 16, textAlign: 'center',
                            background: theme.dialogBg,
                            border: `1px solid ${theme.borderSecondary}`,
                            boxShadow: '0 16px 48px rgba(0,0,0,0.4)'
                        }}
                        onClick={e => e.stopPropagation()}
                    >
                        {/* App icon */}
                        <div style={{
                            width: 80, height: 80, margin: '0 auto 16px',
                            borderRadius: 18, display: 'flex', alignItems: 'center', justifyContent: 'center',
                            background: isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)',
                            border: `1px solid ${theme.border}`, padding: 4, overflow: 'hidden'
                        }}>
                            <img src="/logo.png" alt="ReVid" style={{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: 14 }} />
                        </div>

                        {/* App name */}
                        <h2 style={{ fontSize: 22, fontWeight: 700, marginBottom: 4, color: theme.text }}>
                            ReVid
                        </h2>

                        {/* Version */}
                        <p style={{ fontSize: 13, marginBottom: 16, color: theme.textTertiary }}>
                            v0.1.0
                        </p>

                        {/* Description */}
                        <p style={{ fontSize: 13, lineHeight: 1.6, marginBottom: 24, color: theme.textSecondary }}>
                            {t('appDescription')}
                        </p>

                        {/* GitHub link */}
                        <div style={{ marginBottom: 20 }}>
                            <a
                                href="https://github.com/Jeffrey0117/ReVid"
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                    fontSize: 13, color: theme.textTertiary,
                                    textDecoration: 'none', display: 'inline-flex',
                                    alignItems: 'center', gap: 6
                                }}
                                onMouseEnter={e => e.currentTarget.style.color = theme.text}
                                onMouseLeave={e => e.currentTarget.style.color = theme.textTertiary}
                                onClick={e => e.stopPropagation()}
                            >
                                <svg width="14" height="14" fill="currentColor" viewBox="0 0 24 24">
                                    <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
                                </svg>
                                GitHub
                            </a>
                        </div>

                        {/* Copyright */}
                        <p style={{ fontSize: 11, marginBottom: 20, color: theme.textTertiary }}>
                            © 2025 ReVid
                        </p>

                        {/* Close button */}
                        <button
                            className="btn btn-ghost"
                            onClick={() => setShowAbout(false)}
                            style={{ padding: '6px 24px', fontSize: 13 }}
                        >
                            {t('close')}
                        </button>
                    </div>
                </div>
            )}

            {/* Course context menu */}
            {courseContextMenu && (
                <>
                    <div
                        style={{ position: 'fixed', inset: 0, zIndex: 998 }}
                        onClick={() => setCourseContextMenu(null)}
                    />
                    <div style={{
                        position: 'fixed',
                        left: courseContextMenu.x,
                        top: courseContextMenu.y,
                        zIndex: 999,
                        minWidth: 140, padding: '4px 0',
                        borderRadius: 8,
                        background: theme.dialogBg,
                        border: `1px solid ${theme.borderSecondary}`,
                        boxShadow: '0 4px 16px rgba(0,0,0,0.3)'
                    }}>
                        <button
                            onClick={() => {
                                setRenamingCourseId(courseContextMenu.courseId);
                                setCourseContextMenu(null);
                            }}
                            style={{
                                width: '100%', display: 'flex', alignItems: 'center', gap: 8,
                                padding: '8px 12px', fontSize: 13,
                                color: theme.textSecondary, background: 'transparent',
                                border: 'none', cursor: 'pointer', textAlign: 'left'
                            }}
                            onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                        >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                            </svg>
                            {t('rename')}
                        </button>
                        <button
                            onClick={() => {
                                const c = theater.activeCourses.find(x => x.id === courseContextMenu.courseId);
                                // Prefer a high-res cover; the music view falls back if maxres is missing.
                                const cover = c?.thumbnail
                                    ? c.thumbnail.replace('/mqdefault.jpg', '/hqdefault.jpg')
                                    : null;
                                if (cover) theater.setFolderCover(theater.selectedFolderId, cover);
                                setCourseContextMenu(null);
                            }}
                            style={{
                                width: '100%', display: 'flex', alignItems: 'center', gap: 8,
                                padding: '8px 12px', fontSize: 13,
                                color: theme.textSecondary, background: 'transparent',
                                border: 'none', cursor: 'pointer', textAlign: 'left'
                            }}
                            onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                        >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
                            </svg>
                            {t('setAsCover')}
                        </button>
                        <button
                            onClick={() => {
                                theater.removeCourse(theater.selectedFolderId, courseContextMenu.courseId);
                                setCourseContextMenu(null);
                            }}
                            style={{
                                width: '100%', display: 'flex', alignItems: 'center', gap: 8,
                                padding: '8px 12px', fontSize: 13,
                                color: '#ef4444', background: 'transparent',
                                border: 'none', cursor: 'pointer', textAlign: 'left'
                            }}
                            onMouseEnter={e => e.currentTarget.style.background = theme.hoverBg}
                            onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                        >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                            </svg>
                            {t('delete')}
                        </button>
                    </div>
                </>
            )}

            {/* Toast */}
            {toast && (
                <div style={{
                    position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
                    padding: '8px 20px', borderRadius: 8, background: 'rgba(0,0,0,0.85)',
                    color: '#fff', fontSize: 14, zIndex: 999
                }}>
                    {toast}
                </div>
            )}

            {/* Alert Modal */}
            {alertModal && (
                <div style={{
                    position: 'fixed', inset: 0, zIndex: 1000,
                    background: 'rgba(0,0,0,0.5)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    backdropFilter: 'blur(4px)'
                }}
                onClick={() => setAlertModal(null)}
                >
                    <div
                        style={{
                            background: isDark ? '#1f1f1f' : '#fff',
                            borderRadius: 12,
                            padding: '24px 32px',
                            minWidth: 280,
                            boxShadow: '0 8px 32px rgba(0,0,0,0.3)',
                            textAlign: 'center'
                        }}
                        onClick={e => e.stopPropagation()}
                    >
                        <div style={{
                            fontSize: 15,
                            color: isDark ? '#fff' : '#1f2937',
                            marginBottom: 20,
                            lineHeight: 1.5
                        }}>
                            {alertModal.message}
                        </div>
                        <button
                            onClick={() => setAlertModal(null)}
                            style={{
                                padding: '8px 24px',
                                borderRadius: 8,
                                background: theme.accent,
                                color: '#fff',
                                fontSize: 14,
                                fontWeight: 500,
                                border: 'none',
                                cursor: 'pointer'
                            }}
                        >
                            {t('confirm')}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
