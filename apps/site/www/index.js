// www.kartacms.com: every address goes to the same one on kartacms.com.
export default {
  fetch(request) {
    const url = new URL(request.url);
    url.protocol = "https:";
    url.hostname = "kartacms.com";
    url.port = "";
    return Response.redirect(url.href, 301);
  },
};
