// 저장한 화면 모드를 첫 그리기 전에 적용한다 (src/Theme.tsx).
// index.html 안에 직접 쓰지 않는 이유: 콘텐츠 보안 정책(CSP)이 페이지 안에 적힌 스크립트를 막는다.
try {
  var t = localStorage.getItem("theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
