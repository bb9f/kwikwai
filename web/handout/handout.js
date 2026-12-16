/* 导出讲义（离线 HTML）里的交互脚本：点图放大、目录高亮、手机目录、打印展开。导出时内联进讲义文件。 */
(function () {
  // 点击课件图放大
  document.querySelectorAll('.slide').forEach(function (fig) {
    fig.addEventListener('click', function () {
      var box = document.createElement('div');
      box.className = 'lightbox';
      box.innerHTML = '<img src="' + fig.querySelector('img').src + '" alt="">';
      box.addEventListener('click', function () { box.remove(); });
      document.body.append(box);
    });
  });
  addEventListener('keydown', function (e) { if (e.key === 'Escape') { var b = document.querySelector('.lightbox'); if (b) b.remove(); } });

  // 目录高亮：当前页 + 所在部分
  var links = Array.prototype.slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var byId = {};
  links.forEach(function (a) { byId[a.getAttribute('href').slice(1)] = a; });
  var pages = Array.prototype.slice.call(document.querySelectorAll('.page'));
  var ticking = false;
  function sync() {
    ticking = false;
    var best = null;
    for (var i = 0; i < pages.length; i++) if (pages[i].getBoundingClientRect().top <= 140) best = pages[i];
    links.forEach(function (a) { a.classList.remove('active'); });
    if (!best) return;
    var a = byId[best.id];
    if (a) {
      a.classList.add('active');
      var r = a.getBoundingClientRect();
      if (r.top < 40 || r.bottom > innerHeight - 40) a.scrollIntoView({ block: 'center' });
    }
    var part = best.closest('.part');
    if (part && byId[part.id]) byId[part.id].classList.add('active');
  }
  addEventListener('scroll', function () { if (!ticking) { ticking = true; requestAnimationFrame(sync); } }, { passive: true });
  sync();

  // 手机目录
  var btn = document.getElementById('toc-btn');
  btn.addEventListener('click', function (e) { e.stopPropagation(); document.body.classList.toggle('toc-open'); });
  document.addEventListener('click', function (e) {
    if (e.target.closest('.toc a') || !e.target.closest('.toc')) document.body.classList.remove('toc-open');
  });

  // 打印时展开要点/术语（逐句翻译不打印）
  addEventListener('beforeprint', function () { document.querySelectorAll('details.extra').forEach(function (d) { d.dataset.o = d.open; d.open = true; }); });
  addEventListener('afterprint', function () { document.querySelectorAll('details.extra').forEach(function (d) { d.open = d.dataset.o === 'true'; }); });
})();
