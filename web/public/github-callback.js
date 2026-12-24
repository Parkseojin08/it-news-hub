// github-callback.html 이 읽는다. 페이지 안에 직접 쓰면 콘텐츠 보안 정책(CSP)이 막는다.
// GitHub App 설치·승인 뒤 돌아오는 곳. 받은 code 는 이 탭의 sessionStorage 에만 잠시 두고 주소에서 지운다.
// 앱(로그인 라이브러리)이 ?code= 를 자기 로그인 응답으로 오해하지 않도록 앱 밖의 이 페이지에서 받는다.
(function () {
  var q = new URLSearchParams(location.search);
  var code = q.get("code");
  if (code && /^[A-Za-z0-9_-]{1,200}$/.test(code)) sessionStorage.setItem("itnh.ghCode", code);
  else if (q.get("setup_action") === "request") sessionStorage.setItem("itnh.ghNote", "조직 관리자에게 설치 승인을 요청했습니다. 승인되면 다시 연결하세요.");
  else sessionStorage.setItem("itnh.ghNote", "GitHub 연결이 완료되지 않았습니다. 다시 시도하세요.");
  location.replace("/#projects");
})();
