// The JavaScript ReVid runs inside a course page. It executes in the page,
// not in the app: nothing here can see React state or anything imported.
// Kept as text exactly as it is injected.

// Defines the focus-mode functions on the page (called when the user toggles).
export const DEFINE_FOCUS_FUNCTIONS = `        (function() {
          // Find video in nested shadow DOMs
          function findVideoInShadow() {
            var queue = [document];
            var visited = new Set();
            while (queue.length > 0) {
              var root = queue.shift();
              if (!root || visited.has(root)) continue;
              visited.add(root);
              try {
                var videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
                if (videos.length > 0) return videos[0];
                var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
                for (var i = 0; i < all.length; i++) {
                  if (all[i].shadowRoot && !visited.has(all[i].shadowRoot)) {
                    queue.push(all[i].shadowRoot);
                  }
                }
              } catch(e) {}
            }
            return null;
          }

          // YouTube rewrites its player's inline size and position on every
          // layout, so a stylesheet does it instead, and nothing is hidden:
          // the player is simply laid over the page.
          var YT_FOCUS_CSS = [
            'html, body { background: #000 !important; overflow: hidden !important; }',
            '#masthead-container { display: none !important; }',
            '#movie_player { position: fixed !important; left: 0 !important; top: 0 !important;',
            '  width: 100vw !important; height: 100vh !important; z-index: 2147483647 !important; background: #000 !important; }',
            '#movie_player video.html5-main-video { left: 0 !important; top: 0 !important;',
            '  width: 100vw !important; height: 100vh !important; object-fit: contain !important; }'
          ].join(' ');
          function enterYouTubeFocus(player) {
            var style = document.getElementById('__revid_yt_focus');
            if (!style) {
              style = document.createElement('style');
              style.id = '__revid_yt_focus';
              style.textContent = YT_FOCUS_CSS;
              document.head.appendChild(style);
            }
            window.__revidFocusTarget = player;
            window.dispatchEvent(new Event('resize'));
            return true;
          }

          window.__revidEnterFocus = function() {
            // YouTube: its own player box. Walking up from the video finds the
            // whole page (ytd-app) instead, or, while the player is still being
            // built, a video outside it, and then the entire page got hidden.
            var ytPlayer = document.querySelector('#movie_player');
            if (ytPlayer && ytPlayer.querySelector('video')) return enterYouTubeFocus(ytPlayer);
            var video = findVideoInShadow();
            if (!video) {
              console.log('[ReVid] Focus: No video found');
              return false;
            }
            console.log('[ReVid] Focus: Found video, applying focus mode');

            // Find the custom video player container (hls-video, video-js, etc.)
            var videoContainer = null;
            var el = video;
            while (el && el !== document.body) {
              if (el.tagName && (el.tagName.includes('-') || el.classList.contains('video-player'))) {
                videoContainer = el;
              }
              el = el.parentElement || el.host; // host for shadow DOM
            }
            if (!videoContainer) {
              // Find through shadow host chain
              var root = video.getRootNode();
              while (root && root !== document) {
                if (root.host) {
                  videoContainer = root.host;
                  root = root.host.getRootNode();
                } else break;
              }
            }

            var targetEl = videoContainer || video;
            window.__revidFocusTarget = targetEl;

            // Hide everything except the video container
            window.__revidOriginalStyles = [];
            var all = document.body.querySelectorAll('*');
            for (var i = 0; i < all.length; i++) {
              var item = all[i];
              if (item !== targetEl && !item.contains(targetEl) && !targetEl.contains(item)) {
                window.__revidOriginalStyles.push({ el: item, display: item.style.display });
                item.style.setProperty('display', 'none', 'important');
              }
            }

            // Fullscreen the video container
            var w = window.innerWidth;
            var h = window.innerHeight;
            targetEl.style.setProperty('position', 'fixed', 'important');
            targetEl.style.setProperty('top', '0px', 'important');
            targetEl.style.setProperty('left', '0px', 'important');
            targetEl.style.setProperty('width', w + 'px', 'important');
            targetEl.style.setProperty('height', h + 'px', 'important');
            targetEl.style.setProperty('max-width', 'none', 'important');
            targetEl.style.setProperty('max-height', 'none', 'important');
            targetEl.style.setProperty('z-index', '2147483647', 'important');
            targetEl.style.setProperty('background', '#000', 'important');
            targetEl.style.setProperty('margin', '0', 'important');
            targetEl.style.setProperty('padding', '0', 'important');

            // Style html and body
            document.documentElement.style.setProperty('background', '#000', 'important');
            document.documentElement.style.setProperty('overflow', 'hidden', 'important');
            document.body.style.setProperty('background', '#000', 'important');
            document.body.style.setProperty('overflow', 'hidden', 'important');
            document.body.style.setProperty('margin', '0', 'important');
            document.body.style.setProperty('padding', '0', 'important');
            window.dispatchEvent(new Event('resize'));

            // Pages rebuild their player (YouTube does on every new video): if
            // the box we kept is gone or has no size, the user sees a blank
            // page, so take it again.
            clearInterval(window.__revidFocusGuard);
            window.__revidFocusGuard = setInterval(function() {
              var t = window.__revidFocusTarget;
              if (!t) return;
              var r = t.getBoundingClientRect();
              var hasVideo = t.tagName === 'VIDEO' || !!t.querySelector('video');
              if (!t.isConnected || !hasVideo || r.width < 2 || r.height < 2) {
                window.__revidExitFocus();
                window.__revidEnterFocus();
              }
            }, 1500);

            return true;
          };

          window.__revidExitFocus = function() {
            var ytStyle = document.getElementById('__revid_yt_focus');
            if (ytStyle) {
              ytStyle.remove();
              window.__revidFocusTarget = null;
              window.dispatchEvent(new Event('resize'));
            }
            clearInterval(window.__revidFocusGuard);
            window.__revidFocusGuard = null;
            // Restore hidden elements
            if (window.__revidOriginalStyles) {
              for (var i = 0; i < window.__revidOriginalStyles.length; i++) {
                var item = window.__revidOriginalStyles[i];
                item.el.style.display = item.display || '';
              }
              window.__revidOriginalStyles = null;
            }

            // Restore focus target styles
            var targetEl = window.__revidFocusTarget;
            if (targetEl) {
              targetEl.style.position = '';
              targetEl.style.top = '';
              targetEl.style.left = '';
              targetEl.style.width = '';
              targetEl.style.height = '';
              targetEl.style.maxWidth = '';
              targetEl.style.maxHeight = '';
              targetEl.style.zIndex = '';
              targetEl.style.background = '';
              targetEl.style.margin = '';
              targetEl.style.padding = '';
              window.__revidFocusTarget = null;
            }

            // Restore document styles
            document.documentElement.style.background = '';
            document.documentElement.style.overflow = '';
            document.body.style.background = '';
            document.body.style.overflow = '';
            document.body.style.margin = '';
            document.body.style.padding = '';
          };
        })();
      `;

// Records the clicks that lead to the video, so they can be replayed next time.
export const CLICK_TRACKING_SCRIPT = `        (function() {
          if (window.__revidClickTracking) {
            console.log('[ReVid] Click tracking already active, clicks so far:', window.__revidRecordedClicks?.length || 0);
            return;
          }
          window.__revidClickTracking = true;
          window.__revidRecordedClicks = [];
          console.log('[ReVid] Click tracking initialized');

          // Generate a unique selector for an element
          function getSelector(el) {
            if (!el || el === document.body || el === document.documentElement) return null;

            // Try ID first
            if (el.id) return '#' + CSS.escape(el.id);

            // Try data attributes
            if (el.dataset.testid) return '[data-testid="' + el.dataset.testid + '"]';
            if (el.dataset.id) return '[data-id="' + el.dataset.id + '"]';

            // Build selector with tag, classes, and text
            var selector = el.tagName.toLowerCase();
            if (el.className && typeof el.className === 'string') {
              var classes = el.className.trim().split(/\\s+/).filter(function(c) {
                return c && !c.match(/^(hover|active|focus|selected|ng-|_)/);
              }).slice(0, 3);
              if (classes.length > 0) {
                selector += '.' + classes.map(function(c) { return CSS.escape(c); }).join('.');
              }
            }

            // Add text content hint for buttons/links
            var text = (el.textContent || '').trim().substring(0, 50);
            if (text && (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button')) {
              return { selector: selector, text: text };
            }

            // Add nth-child for uniqueness
            var parent = el.parentElement;
            if (parent) {
              var siblings = Array.from(parent.children).filter(function(c) {
                return c.tagName === el.tagName;
              });
              if (siblings.length > 1) {
                var index = siblings.indexOf(el) + 1;
                selector += ':nth-of-type(' + index + ')';
              }
            }

            return { selector: selector, parentSelector: getSelector(parent) };
          }

          document.addEventListener('click', function(e) {
            // Skip if video already found
            if (window.__revidVideoFound) return;

            var target = e.target;
            // Skip clicks on video elements
            if (target.tagName === 'VIDEO') return;

            var info = getSelector(target);
            if (info) {
              var clickData = {
                selector: typeof info === 'string' ? info : info.selector,
                text: info.text || null,
                parentSelector: info.parentSelector || null,
                timestamp: Date.now()
              };
              window.__revidRecordedClicks.push(clickData);
              console.log('[ReVid] Click recorded:', clickData.selector, clickData.text || '', '| Total:', window.__revidRecordedClicks.length);
            }
          }, true);
        })();
      `;

// Finds the video, through shadow roots too, and reports its real src (not a blob).
export const CHECK_VIDEO_SCRIPT = `        (function() {
          var shadowRootsFound = 0;
          var queue = [document];
          var visited = new Set();
          var foundVideo = null;
          var realSrc = '';

          // First pass: find custom video players with real src (hls-video, video-js, etc.)
          try {
            var customPlayers = document.querySelectorAll('hls-video, video-js, media-player, [data-video-src]');
            for (var i = 0; i < customPlayers.length; i++) {
              var src = customPlayers[i].getAttribute('src') || customPlayers[i].dataset.videoSrc || '';
              if (src && !src.startsWith('blob:')) {
                realSrc = src;
                break;
              }
            }
          } catch(e) {}

          // BFS to find <video> element
          while (queue.length > 0) {
            var root = queue.shift();
            if (!root || visited.has(root)) continue;
            visited.add(root);

            // Check for video elements
            try {
              var videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
              if (videos.length > 0) {
                foundVideo = videos[0];
                // Try to get non-blob src
                var vSrc = foundVideo.src || foundVideo.currentSrc || '';
                if (vSrc && !vSrc.startsWith('blob:')) {
                  realSrc = vSrc;
                }
                if (!realSrc && foundVideo.querySelector) {
                  var source = foundVideo.querySelector('source');
                  if (source && source.src && !source.src.startsWith('blob:')) {
                    realSrc = source.src;
                  }
                }
              }
            } catch(e) {}

            // Also check custom elements in this root for src attribute
            try {
              var customs = root.querySelectorAll ? root.querySelectorAll('hls-video, video-js, media-player') : [];
              for (var k = 0; k < customs.length; k++) {
                var csrc = customs[k].getAttribute('src') || '';
                if (csrc && !csrc.startsWith('blob:')) {
                  realSrc = csrc;
                }
              }
            } catch(e) {}

            // Queue all shadow roots
            try {
              var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
              for (var i = 0; i < all.length; i++) {
                if (all[i].shadowRoot && !visited.has(all[i].shadowRoot)) {
                  shadowRootsFound++;
                  queue.push(all[i].shadowRoot);
                }
              }
            } catch(e) {}

            // Queue iframes
            try {
              var iframes = root.querySelectorAll ? root.querySelectorAll('iframe') : [];
              for (var j = 0; j < iframes.length; j++) {
                try {
                  var iframeDoc = iframes[j].contentDocument || (iframes[j].contentWindow && iframes[j].contentWindow.document);
                  if (iframeDoc && !visited.has(iframeDoc)) {
                    queue.push(iframeDoc);
                  }
                } catch(e) {}
              }
            } catch(e) {}
          }

          if (foundVideo) {
            // Use real src if found, otherwise use whatever we got (even blob)
            var finalSrc = realSrc || foundVideo.src || foundVideo.currentSrc || '';
            return { found: true, duration: foundVideo.duration || 0, src: finalSrc, isBlob: finalSrc.startsWith('blob:') };
          }

          return { found: false, debug: { shadowRootsFound: shadowRootsFound } };
        })();
      `;

// Draws the current frame of the video to a small JPEG data URL.
export const CAPTURE_THUMBNAIL_SCRIPT = `        (function() {
          return new Promise(function(resolve) {
            // BFS to find video in Shadow DOM
            function findVideo() {
              var queue = [document];
              var visited = new Set();
              while (queue.length > 0) {
                var root = queue.shift();
                if (!root || visited.has(root)) continue;
                visited.add(root);
                try {
                  var videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
                  if (videos.length > 0) return videos[0];
                  var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
                  for (var i = 0; i < all.length; i++) {
                    if (all[i].shadowRoot && !visited.has(all[i].shadowRoot)) {
                      queue.push(all[i].shadowRoot);
                    }
                  }
                } catch(e) {}
              }
              return null;
            }

            var v = findVideo();
            if (!v) return resolve(null);

            var tryCapture = function() {
              if (v.readyState < 2 || v.videoWidth === 0) return false;
              try {
                var canvas = document.createElement('canvas');
                canvas.width = Math.min(v.videoWidth, 320);
                canvas.height = Math.round(canvas.width * v.videoHeight / v.videoWidth);
                var ctx = canvas.getContext('2d');
                ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
                return canvas.toDataURL('image/jpeg', 0.7);
              } catch(e) { return null; }
            };

            var result = tryCapture();
            if (result) return resolve(result);

            // Wait for video to be ready
            var attempts = 0;
            var interval = setInterval(function() {
              attempts++;
              var result = tryCapture();
              if (result || attempts > 20) {
                clearInterval(interval);
                resolve(result);
              }
            }, 500);
          });
        })();
      `;

// Declares findVideo(): the first <video> on the page, searching shadow roots
// breadth-first. The focus-mode controls put this in front of their own line.
export const FIND_VIDEO_SCRIPT = `    function findVideo() {
      var queue = [document];
      var visited = new Set();
      while (queue.length > 0) {
        var root = queue.shift();
        if (!root || visited.has(root)) continue;
        visited.add(root);
        try {
          var videos = root.querySelectorAll ? root.querySelectorAll('video') : [];
          if (videos.length > 0) return videos[0];
          var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (var i = 0; i < all.length; i++) {
            if (all[i].shadowRoot && !visited.has(all[i].shadowRoot)) {
              queue.push(all[i].shadowRoot);
            }
          }
        } catch(e) {}
      }
      return null;
    }
  `;

// Clicks one recorded step again: the element is looked for by selector, then
// by its text, then inside its recorded parent.
export const replayClickScript = (click) => `              (function() {
                function findElement(selector, text, parentSelector) {
                  var candidates = document.querySelectorAll(selector);
                  if (candidates.length === 1) return candidates[0];
                  if (text && candidates.length > 1) {
                    for (var i = 0; i < candidates.length; i++) {
                      if (candidates[i].textContent.trim().includes(text)) return candidates[i];
                    }
                  }
                  if (parentSelector) {
                    var parent = document.querySelector(parentSelector);
                    if (parent) {
                      var child = parent.querySelector(selector);
                      if (child) return child;
                    }
                  }
                  if (text) {
                    var all = document.querySelectorAll('button, a, [role="button"], [onclick]');
                    for (var j = 0; j < all.length; j++) {
                      if (all[j].textContent.trim().includes(text)) return all[j];
                    }
                  }
                  return candidates[0] || null;
                }
                var el = findElement(${JSON.stringify(click.selector)}, ${JSON.stringify(click.text)}, ${JSON.stringify(click.parentSelector)});
                if (el) { el.click(); return true; }
                return false;
              })();
            `;
