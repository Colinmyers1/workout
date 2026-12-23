/* PathFit v1.0 push-only service worker. Zero offline storage or request interception. */
"use strict";

var DEFAULT_TITLE = "PathFit";
var DEFAULT_BODY = "You have an update ready.";
var SESSION_PATH_RE = /^\/s\/[A-Za-z0-9_-]{4,80}$/;
var CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function sanitizeTargetPath(raw) {
  if (typeof raw !== "string") {
    return "/";
  }
  if (
    raw.length === 0 ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    raw.includes("%") ||
    raw.includes("://") ||
    CONTROL_CHAR_RE.test(raw)
  ) {
    return "/";
  }
  if (raw === "/" || SESSION_PATH_RE.test(raw)) {
    return raw;
  }
  return "/";
}

function sanitizeText(raw, fallback, maxLen) {
  if (typeof raw !== "string") {
    return fallback;
  }
  var trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

self.addEventListener("install", function () {
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", function (event) {
  var title = DEFAULT_TITLE;
  var body = DEFAULT_BODY;
  var targetUrl = "/";
  var tag = "pathfit-alert";

  if (event.data) {
    try {
      var parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        title = sanitizeText(parsed.title, DEFAULT_TITLE, 80);
        body = sanitizeText(parsed.body, DEFAULT_BODY, 200);
        targetUrl = sanitizeTargetPath(parsed.url);
        if (typeof parsed.tag === "string" && /^[a-z0-9_-]{1,40}$/.test(parsed.tag)) {
          tag = parsed.tag;
        }
      }
    } catch (_err) {
      title = DEFAULT_TITLE;
      body = DEFAULT_BODY;
      targetUrl = "/";
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body: body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: tag,
      data: { url: targetUrl },
    })
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var rawUrl =
    event.notification && event.notification.data
      ? event.notification.data.url
      : "/";
  var targetUrl = sanitizeTargetPath(rawUrl);

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (windowClients) {
        var origin = self.location.origin;
        for (var i = 0; i < windowClients.length; i += 1) {
          var client = windowClients[i];
          var isSameOrigin = false;
          try {
            isSameOrigin = new URL(client.url).origin === origin;
          } catch (_err) {
            isSameOrigin = false;
          }
          if (client.url && isSameOrigin && "focus" in client) {
            if ("navigate" in client && client.url !== origin + targetUrl) {
              return client.navigate(targetUrl).then(function () {
                return client.focus();
              });
            }
            return client.focus();
          }
        }
        return self.clients.openWindow(targetUrl);
      })
  );
});
