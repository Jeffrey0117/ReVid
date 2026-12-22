const REVID_VERSION = 1;

/**
 * Generate a filesystem-safe filename from a title.
 */
export const generateRevidFileName = (title) => {
  if (!title) return 'untitled.revid';
  const safe = title
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 100);
  return `${safe || 'untitled'}.revid`;
};

/**
 * Convert a course object to .revid JSON format.
 * @param {object} course - course from useWebTheater
 * @param {object} options - { includeProgress: boolean }
 */
export const createRevidFile = (course, options = {}) => {
  const { includeProgress = true } = options;

  const revid = {
    v: REVID_VERSION,
    type: 'virtual-video',
    url: course.url,
    title: course.title || course.url,
    platform: course.platform || 'custom',
    thumbnail: course.thumbnail || null,
  };

  if (includeProgress && course.progress) {
    revid.progress = {
      lastPosition: course.progress.lastPosition || 0,
      duration: course.progress.duration || 0,
      lastWatched: course.progress.lastWatched || null,
      completed: course.progress.completed || false,
    };
  }

  if (course.source) {
    revid.source = { ...course.source };
  }

  return revid;
};

/**
 * Create a collection export object from folders.
 * @param {Array} folders - array of folder objects
 * @param {object} options - { includeProgress: boolean }
 */
export const createRevidCollection = (folders, options = {}) => {
  const { includeProgress = true } = options;

  return {
    v: REVID_VERSION,
    type: 'revid-collection',
    exportedAt: Date.now(),
    folders: folders.map(folder => ({
      id: folder.id,
      name: folder.name,
      platform: folder.platform,
      courses: (folder.courses || [])
        .filter(c => !c.deletedAt)
        .map(c => createRevidFile(c, { includeProgress })),
    })),
  };
};

/**
 * A course address must be a web address. A .revid file comes from someone
 * else and opens on a double-click; with file: it would load a page off the
 * disk, and as a network path on Windows it would make this machine sign in
 * to whatever server the address names.
 */
export const isSafeCourseUrl = (url) => {
  if (typeof url !== 'string') return false;
  try {
    const { protocol } = new URL(url.trim());
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * A thumbnail is shown in an <img>, so it gets the same care: web images,
 * inline images, or a file on this machine's own disks. Network paths and
 * every other scheme are dropped (the app fetches a fresh one when missing).
 */
export const safeThumbnail = (thumbnail) => {
  if (typeof thumbnail !== 'string' || !thumbnail) return null;
  // A browser drops tabs and line breaks from an address before reading it,
  // so "fi<tab>le:" would pass a check on the text and still load as file:.
  // No real thumbnail address has control characters in it.
  if (/[\x00-\x1f\x7f]/.test(thumbnail)) return null;
  const value = thumbnail.trim();
  if (/^[\\/]{2}/.test(value)) return null;
  const scheme = /^([a-z][a-z0-9+.-]+):/i.exec(value)?.[1].toLowerCase();
  if (!scheme) return value;
  if (scheme === 'http' || scheme === 'https') return value;
  if (scheme === 'data') return /^data:image\//i.test(value) ? value : null;
  return null;
};

/**
 * Validate a parsed .revid JSON object.
 * Returns { valid: boolean, error?: string }
 */
export const validateRevidFile = (data) => {
  if (!data || typeof data !== 'object') {
    return { valid: false, error: 'Invalid data: not an object' };
  }

  if (data.type === 'revid-collection') {
    if (!Array.isArray(data.folders)) {
      return { valid: false, error: 'Collection missing folders array' };
    }
    return { valid: true };
  }

  if (data.type !== 'virtual-video') {
    return { valid: false, error: `Unknown type: ${data.type}` };
  }

  if (!data.url || typeof data.url !== 'string') {
    return { valid: false, error: 'Missing or invalid url' };
  }

  if (!isSafeCourseUrl(data.url)) {
    return { valid: false, error: 'Only http(s) course addresses can be imported' };
  }

  return { valid: true };
};

/**
 * The courses of one folder in a collection file, as course objects. Each one
 * is checked like a single .revid file; the ones that fail are left out
 * rather than refusing the whole backup.
 */
export const revidListToCourses = (list) => (
  (Array.isArray(list) ? list : [])
    .filter(item => item?.type === 'virtual-video' && validateRevidFile(item).valid)
    .map(item => revidToCourse(item))
);

/**
 * Convert a .revid object back to a course object for useWebTheater.
 */
export const revidToCourse = (revidData) => {
  const now = Date.now();
  const id = `${now}-${Math.random().toString(36).substr(2, 9)}`;

  return {
    id,
    url: revidData.url,
    title: revidData.title || revidData.url,
    thumbnail: safeThumbnail(revidData.thumbnail),
    platform: revidData.platform || 'custom',
    progress: revidData.progress
      ? {
          lastPosition: revidData.progress.lastPosition || 0,
          duration: revidData.progress.duration || 0,
          lastWatched: revidData.progress.lastWatched || null,
          completed: revidData.progress.completed || false,
        }
      : {
          lastPosition: 0,
          duration: 0,
          lastWatched: null,
          completed: false,
        },
    addedAt: now,
    updatedAt: now,
    deletedAt: null,
  };
};
