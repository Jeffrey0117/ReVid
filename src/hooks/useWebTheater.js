import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { extractYouTubeVideoId } from '../utils/youtubeUrl';
import { validateRevidFile, revidToCourse, revidListToCourses } from '../utils/revidFile';
import { touch, markDeleted, visibleFolders, normalizeLoadedFolders } from '../utils/theaterRecords';

const generateId = () => `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

const getYouTubeThumbnail = (url) => {
  const videoId = extractYouTubeVideoId(url);
  return videoId ? `https://img.youtube.com/vi/${videoId}/mqdefault.jpg` : null;
};

/**
 * Hook for managing virtual course theater with file-based persistence.
 *
 * Data Model:
 *   Folder { id, name, platform, courses[], createdAt, updatedAt, deletedAt }
 *   Course { id, url, title, thumbnail, platform,
 *            progress: { lastPosition, duration, lastWatched, completed },
 *            addedAt, updatedAt, deletedAt }
 *
 * Content changes stamp `updatedAt` and deletes leave tombstones (see
 * utils/theaterRecords.js) so the library can be synced. `allFolders` keeps
 * the tombstones; everything exposed to the UI is the visible subset.
 */
export const useWebTheater = () => {
  const [allFolders, setFolders] = useState([]);
  const folders = useMemo(() => visibleFolders(allFolders), [allFolders]);
  const [selectedFolderId, setSelectedFolderId] = useState(null);
  const [activeCourseId, setActiveCourseId] = useState(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [loadRecovered, setLoadRecovered] = useState(false);
  const initialLoadDone = useRef(false);
  const pendingSaveRef = useRef(null);

  // Load from file on mount.
  // On load failure isLoaded stays false, which blocks the save effect —
  // otherwise the empty initial state would overwrite the library on disk.
  useEffect(() => {
    if (initialLoadDone.current) return;
    initialLoadDone.current = true;

    const loadData = async () => {
      try {
        const api = window.electronAPI;
        if (api?.loadTheaterData) {
          const result = await api.loadTheaterData();
          if (result && result.success === false) {
            console.error('[useWebTheater] Load failed, saves disabled:', result.error);
            setLoadError(result.error || 'unknown error');
            return;
          }
          if (result?.recovered) setLoadRecovered(true);
          const data = result?.data;
          if (data && Array.isArray(data)) {
            const normalized = normalizeLoadedFolders(data);
            setFolders(normalized);
            const firstVisible = visibleFolders(normalized)[0];
            if (firstVisible) {
              setSelectedFolderId(firstVisible.id);
            }
          }
        }
        setIsLoaded(true);
      } catch (e) {
        console.error('[useWebTheater] Failed to load, saves disabled:', e);
        setLoadError(e.message || 'unknown error');
      }
    };

    loadData();
  }, []);

  // Debounced save to file
  useEffect(() => {
    if (!isLoaded) return; // Don't save before initial load (or after a failed one)

    pendingSaveRef.current = allFolders;
    const timeoutId = setTimeout(() => {
      pendingSaveRef.current = null;
      const api = window.electronAPI;
      if (api?.saveTheaterData) {
        api.saveTheaterData(allFolders).catch(e => {
          console.error('[useWebTheater] Failed to save:', e);
        });
      }
    }, 500);
    return () => clearTimeout(timeoutId);
  }, [allFolders, isLoaded]);

  // Flush a still-debounced save when the window closes (or the hook unmounts),
  // so quitting the app right after a change doesn't drop it.
  useEffect(() => {
    const flush = () => {
      const pending = pendingSaveRef.current;
      if (pending == null) return;
      pendingSaveRef.current = null;
      window.electronAPI?.saveTheaterData?.(pending)?.catch?.(() => {});
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, []);

  // Selected folder (computed)
  const selectedFolder = useMemo(
    () => folders.find(f => f.id === selectedFolderId) || null,
    [folders, selectedFolderId]
  );

  // Keep a folder selected when folders appear or the selected one vanishes
  // without a local action (e.g. synced in from / deleted on another machine).
  useEffect(() => {
    if (selectedFolder || folders.length === 0) return;
    setSelectedFolderId(folders[0].id);
    setActiveCourseId(null);
  }, [selectedFolder, folders]);

  // Active courses in selected folder (excluding soft-deleted)
  const activeCourses = useMemo(() => {
    if (!selectedFolder) return [];
    return selectedFolder.courses.filter(c => !c.deletedAt);
  }, [selectedFolder]);

  // Active course object
  const activeCourse = useMemo(() => {
    if (!activeCourseId || !selectedFolder) return null;
    return selectedFolder.courses.find(c => c.id === activeCourseId && !c.deletedAt) || null;
  }, [activeCourseId, selectedFolder]);

  // --- Folder CRUD ---

  const createFolder = useCallback((name, platform = 'custom') => {
    const now = Date.now();
    const newFolder = {
      id: generateId(),
      name: name || 'New Folder',
      platform,
      courses: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    setFolders(prev => [...prev, newFolder]);
    setSelectedFolderId(newFolder.id);
    return newFolder;
  }, []);

  const renameFolder = useCallback((folderId, newName) => {
    setFolders(prev => prev.map(f =>
      f.id === folderId ? touch({ ...f, name: newName }) : f
    ));
  }, []);

  // Music-album mode: play the folder like an album (one cover, auto-advance).
  const toggleMusicMode = useCallback((folderId) => {
    setFolders(prev => prev.map(f =>
      f.id === folderId ? touch({ ...f, musicMode: !f.musicMode }) : f
    ));
  }, []);

  const setFolderCover = useCallback((folderId, cover) => {
    setFolders(prev => prev.map(f =>
      f.id === folderId ? touch({ ...f, cover }) : f
    ));
  }, []);

  // Reorder: drop the dragged course at the target course's position.
  // The order belongs to the folder, so reordering stamps the folder.
  const moveCourse = useCallback((folderId, draggedId, targetId) => {
    if (!draggedId || draggedId === targetId) return;
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      const courses = [...f.courses];
      const from = courses.findIndex(c => c.id === draggedId);
      if (from < 0) return f;
      const [moved] = courses.splice(from, 1);
      const to = targetId ? courses.findIndex(c => c.id === targetId) : courses.length;
      courses.splice(to < 0 ? courses.length : to, 0, moved);
      return touch({ ...f, courses });
    }));
  }, []);

  // Soft delete: keep a tombstone so the deletion can sync to other machines.
  const deleteFolder = useCallback((folderId) => {
    setFolders(prev => prev.map(f => (f.id === folderId ? markDeleted(f) : f)));
    if (selectedFolderId === folderId) {
      setSelectedFolderId(prev => {
        const remaining = folders.filter(f => f.id !== folderId);
        return remaining.length > 0 ? remaining[0].id : null;
      });
    }
  }, [selectedFolderId, folders]);

  const selectFolder = useCallback((folderId) => {
    setSelectedFolderId(folderId);
    setActiveCourseId(null);
  }, []);

  // --- Course CRUD ---

  const updateCourseThumbnail = useCallback((folderId, courseId, thumbnail) => {
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return {
        ...f,
        courses: f.courses.map(c =>
          c.id === courseId ? touch({ ...c, thumbnail }) : c
        )
      };
    }));
  }, []);

  const addCourse = useCallback((folderId, { url, title, platform, thumbnail }) => {
    const autoThumbnail = platform === 'youtube'
      ? getYouTubeThumbnail(url)
      : null;

    const now = Date.now();
    const newCourse = {
      id: generateId(),
      url,
      title: title || url,
      thumbnail: thumbnail || autoThumbnail,
      platform: platform || 'custom',
      progress: {
        lastPosition: 0,
        duration: 0,
        lastWatched: null,
        completed: false
      },
      addedAt: now,
      updatedAt: now,
      deletedAt: null
    };

    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return { ...f, courses: [...f.courses, newCourse] };
    }));

    return newCourse;
  }, []);

  const removeCourse = useCallback((folderId, courseId) => {
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return {
        ...f,
        courses: f.courses.map(c =>
          c.id === courseId ? markDeleted(c) : c
        )
      };
    }));

    if (activeCourseId === courseId) {
      setActiveCourseId(null);
    }
  }, [activeCourseId]);

  const renameCourse = useCallback((folderId, courseId, newTitle) => {
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return {
        ...f,
        courses: f.courses.map(c =>
          c.id === courseId ? touch({ ...c, title: newTitle }) : c
        )
      };
    }));
  }, []);

  // Update course URL and click path (when user navigates to video page)
  const updateCourseUrl = useCallback((folderId, courseId, newUrl, clickPath = null) => {
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return {
        ...f,
        courses: f.courses.map(c => {
          if (c.id !== courseId) return c;
          return touch(clickPath !== null ? { ...c, url: newUrl, clickPath } : { ...c, url: newUrl });
        })
      };
    }));
  }, []);

  // Progress merges on its own lastWatched, so it does not stamp updatedAt.
  const updateProgress = useCallback((folderId, courseId, progress) => {
    setFolders(prev => prev.map(f => {
      if (f.id !== folderId) return f;
      return {
        ...f,
        courses: f.courses.map(c => {
          if (c.id !== courseId) return c;
          return {
            ...c,
            progress: { ...c.progress, ...progress, lastWatched: Date.now() }
          };
        })
      };
    }));
  }, []);

  // Cloud sync: swap in a merged library (updater receives the full list,
  // tombstones included). Only used by useTheaterSync.
  const replaceAllFolders = useCallback((updater) => {
    setFolders(updater);
  }, []);

  const openCourse = useCallback((courseId) => {
    setActiveCourseId(courseId);
  }, []);

  const closeCourse = useCallback(() => {
    setActiveCourseId(null);
  }, []);

  // --- Import ---

  const importRevidFile = useCallback((revidData, targetFolderId) => {
    const validation = validateRevidFile(revidData);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    const fId = targetFolderId || selectedFolderId;
    if (!fId) {
      return { success: false, error: 'No folder selected' };
    }

    const course = revidToCourse(revidData);
    setFolders(prev => prev.map(f => {
      if (f.id !== fId) return f;
      return { ...f, courses: [...f.courses, course] };
    }));

    return { success: true, course };
  }, [selectedFolderId]);

  const importRevidFiles = useCallback((revidDataArray, targetFolderId) => {
    const fId = targetFolderId || selectedFolderId;
    if (!fId) {
      return { success: false, error: 'No folder selected' };
    }

    const courses = [];
    for (const revidData of revidDataArray) {
      const validation = validateRevidFile(revidData);
      if (validation.valid) {
        courses.push(revidToCourse(revidData));
      }
    }

    if (courses.length === 0) {
      return { success: false, error: 'No valid .revid data' };
    }

    setFolders(prev => prev.map(f => {
      if (f.id !== fId) return f;
      return { ...f, courses: [...f.courses, ...courses] };
    }));

    return { success: true, count: courses.length };
  }, [selectedFolderId]);

  const importJsonBackup = useCallback((collectionData, mode = 'merge') => {
    const validation = validateRevidFile(collectionData);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    if (collectionData.type !== 'revid-collection') {
      return { success: false, error: 'Not a collection file' };
    }

    const now = Date.now();
    const importedFolders = (collectionData.folders || []).map(folder => ({
      id: generateId(),
      name: folder?.name || 'Imported Folder',
      platform: folder?.platform || 'custom',
      courses: revidListToCourses(folder?.courses),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }));

    if (mode === 'replace') {
      // Tombstone the current folders rather than dropping them, so the
      // replacement also deletes them on other synced machines.
      setFolders(prev => [
        ...prev.map(f => (f.deletedAt ? f : markDeleted(f, now))),
        ...importedFolders
      ]);
      if (importedFolders.length > 0) {
        setSelectedFolderId(importedFolders[0].id);
      }
    } else {
      setFolders(prev => [...prev, ...importedFolders]);
    }

    return { success: true, count: importedFolders.length };
  }, []);

  return useMemo(() => ({
    folders,
    allFolders,
    isLoaded,
    replaceAllFolders,
    loadError,
    loadRecovered,
    selectedFolder,
    selectedFolderId,
    activeCourses,
    activeCourse,
    activeCourseId,
    selectFolder,
    createFolder,
    renameFolder,
    deleteFolder,
    toggleMusicMode,
    setFolderCover,
    moveCourse,
    addCourse,
    removeCourse,
    renameCourse,
    updateCourseUrl,
    updateProgress,
    updateCourseThumbnail,
    openCourse,
    closeCourse,
    importRevidFile,
    importRevidFiles,
    importJsonBackup,
  }), [
    folders, allFolders, isLoaded, replaceAllFolders,
    loadError, loadRecovered, selectedFolder, selectedFolderId,
    activeCourses, activeCourse, activeCourseId,
    selectFolder, createFolder, renameFolder, deleteFolder,
    toggleMusicMode, setFolderCover, moveCourse,
    addCourse, removeCourse, renameCourse, updateCourseUrl, updateProgress,
    updateCourseThumbnail, openCourse, closeCourse,
    importRevidFile, importRevidFiles, importJsonBackup,
  ]);
};
