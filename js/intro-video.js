// Intro video in the hero.
// Browsers only autoplay a video if it starts muted, so it plays silently
// until the visitor clicks "Play with sound". Then it restarts from the top
// with sound and normal video controls.
(function () {
  var video = document.getElementById('intro-video');
  var btn = document.getElementById('intro-sound');
  var missing = document.getElementById('intro-missing');
  if (!video || !btn) return;

  // Respect people who turn off motion in their OS settings: no autoplay.
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    video.removeAttribute('autoplay');
    video.pause();
  }

  btn.addEventListener('click', function () {
    video.muted = false;
    video.loop = false;
    video.currentTime = 0;
    video.controls = true;
    video.play();
    btn.hidden = true;
  });

  // If the file is missing, show a placeholder instead of an empty box.
  video.addEventListener('error', function () {
    missing.hidden = false;
    btn.hidden = true;
  });
})();
