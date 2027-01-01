# Nhật ký thay đổi

Các thay đổi theo từng phiên bản của plugin Claude Code `ticket-channel` và broker đi kèm, mới nhất ở trên. Cách cài và cập nhật: xem hướng dẫn cho [broker](docs/guide/install.vi.md#nâng-cấp) và [plugin](docs/guide/coordinators.vi.md#plugin-claude-code).

## 0.24.2 (worker Codex không còn kẹt ở "out of credits")

- **Hết quota của gói là hết quota, không phải hết credits.** Workspace ChatGPT Team trả lời "out of credits" khi dùng hết cửa sổ 5 giờ hoặc 7 ngày. Worker hiểu là hết credits, mà trạng thái này chỉ được gỡ khi một turn chạy xong, trong khi worker bị chặn thì không nhận ticket: nó bị coi là không sẵn sàng nhiều ngày sau khi quota đã reset. Giờ worker báo `quota` và sẵn sàng lại khi cửa sổ đó reset.
- **Hết credits thật hoặc lỗi thanh toán cũng tự gỡ.** Trong lúc bị chặn, worker tự thử một turn rất nhỏ 30 phút một lần và khi bấm **Refresh**.

Không có migration. Khởi động lại các worker Codex.

## 0.24.1 (quota của worker Claude hiện đúng)

- **Worker Claude đang rảnh vẫn báo đúng quota.** Trước đây worker chỉ biết quota khi đang chạy phiên, nên dashboard có thể hiện 100% nhiều giờ sau khi quota đã reset. Giờ mỗi worker tự hỏi API lúc kết nối, 10 phút một lần và khi bấm **Refresh** (một yêu cầu rất nhỏ; [chi tiết](docs/guide/workers.vi.md#worker-claude)).
- **Hiện quota tuần của Fable** ("Fable · 7 days"), là 100% khi tài khoản hết credits Fable. Quota này chỉ cảnh báo, không làm worker bị coi là không sẵn sàng. Trước đây nó mang tên "7 days (incl. overage)" và biến mất ngay khi model khác chạy.
- **Hết credits Fable không còn chặn worker** chạy các model khác.
- **Dashboard:** cửa sổ quota đã qua giờ reset được tính là 0% và ghi "has reset".

Không có migration. Khởi động lại các worker Claude. Đặt `TICKET_FABLE_PROBE_SECONDS=0` trong file env của worker để tắt.

## 0.24.0 (coordinator reset được worker bị sập)

- **`reset_worker`.** Sau khi worker bị sập hoặc mất điện, broker vẫn giữ phiên cũ và từ chối phiên mới; trước đây chỉ admin bấm được **Reset session**. Giờ coordinator giải phóng được worker đó bằng `reset_worker`. Tool chỉ dùng được khi worker đang offline và đã vắng ít nhất 2 phút, và không bao giờ đụng tới ticket đang chạy của người khác; ticket của chính coordinator trên worker đó bị đánh dấu thất bại. Nhật ký ghi rõ coordinator nào đã reset.
- **Admin không đổi:** nút trên dashboard vẫn reset được mọi worker, kể cả worker đang chạy.

Không có migration. Adapter không đổi. Coordinator dùng plugin Claude Code có tool này sau khi `/mcp` reconnect.

## 0.23.2 (Opus 5.6 và Sonnet 5.6)

- **Model Claude mới.** Worker Claude nhận `claude-opus-5-6` và `claude-sonnet-5-6` cho ticket, tier và mặc định của worker; tên ngắn `opus` và `sonnet` giờ trỏ tới hai model này. Máy worker cần Claude Code 2.1.354 trở lên (`claude update`).
- **Mặc định của tier không đổi:** đổi ở tab Settings trên dashboard.

Migration 22 thêm giá niêm yết của hai model. Khởi động lại worker Claude cùng với broker.

## 0.23.1 (hai tài khoản Codex trên một máy)

- **Worker Codex có thể có thư mục đăng nhập riêng.** Đặt `CODEX_HOME` trong file env của worker và đăng nhập một lần ở đó: hai tài khoản Codex chạy được trên cùng một máy, mỗi tài khoản có đăng nhập, phiên và quota riêng ([Hai tài khoản Codex trên một máy](docs/guide/workers.vi.md#hai-tài-khoản-codex-trên-một-máy)). Adapter giờ cũng dọn ảnh đã tạo trong thư mục đó, và báo cho Codex biết được đọc các skill ở đó.

Không có migration, giao thức không đổi. Chỉ worker Codex có đặt `CODEX_HOME` mới cần khởi động lại.

## 0.23.0 (ticket được yêu cầu Codex chạy mọi mức effort)

- **Giao việc với mọi mức effort mà model có.** `assign_task` và form New ticket trên dashboard giờ nhận mọi mức effort mà model Codex có (`xhigh`, `max`, `ultra`...), ví dụ `model: "gpt-6.3-astra", effort: "xhigh"`. Trước đây broker từ chối mọi mức trên `high` ("codex has no xhigh effort") và chỉ còn cách đổi mặc định của worker trên dashboard. Model vẫn phải có mức effort đó, và lựa chọn chỉ áp dụng cho ticket đó.
- **Bảng tier không đổi:** tier của Codex vẫn tối đa là `high`, và không có gì tự nâng effort khi ticket không yêu cầu.
- **Hướng dẫn cho coordinator:** đặt model hoặc effort cụ thể khi người vận hành nêu tên, không yêu cầu đổi mặc định của worker trước.

Không có migration. Khởi động lại worker Codex cùng với broker: adapter Codex cũ chạy các mức trên `high` ở mức effort mặc định của model.

## 0.22.2 (worker Claude trên Ubuntu mới cài)

- **Không còn thoát với mã 5 vì thiếu `~/.bash_profile`.** Home của Ubuntu mới cài có `~/.profile` nhưng không có `~/.bash_profile`, nên worker Claude từ chối khởi động. Giờ worker tự tạo `~/.bash_profile` khi khởi động, nạp lại đúng file bash vẫn đọc (`~/.bash_login` hoặc `~/.profile`), nên login shell chạy như cũ; log của worker có ghi việc này. File hay link đã có sẵn thì không bị đụng tới. Tắt sandbox thì không tạo gì.

Không có migration, giao thức không đổi. Khởi động lại worker Claude để nhận bản mới; máy đã có sẵn file này thì không thấy gì khác.

## 0.22.1 (xoá identity đã thu hồi)

- **Xoá identity đã thu hồi mà chưa có lịch sử.** Một identity được cấp trong DB, đã bị thu hồi và không có ticket nào (là chủ hay worker), tin nhắn, sự kiện hay bản ghi usage thì xoá hẳn được, và ID của nó được giải phóng: có thể cấp lại. Trên tab Identities, dòng đã thu hồi có nút **Delete…** (xác nhận bằng cách gõ ID); khi không xoá được, nút bị vô hiệu và lý do hiện ngay bên dưới. Từ CLI: `delete-identity <id>`, cùng quy tắc. Actor dùng file token hay OAuth config bị từ chối (hãy xoá file token hoặc OAuth config rồi khởi động lại broker), identity còn sống phải thu hồi trước, và identity có lịch sử nhận 409 nêu lý do đầu tiên ("has 3 tickets", "has events", ...). Lệnh xoá bỏ identity cùng token và code OAuth, các phiên và dòng model-config của nó trong một transaction, rồi ghi sự kiện `identity_deleted` nêu admin thực hiện (`cli` với CLI); các sự kiện về identity đó vẫn giữ. Mỗi dòng của `GET /api/identities` có thêm `deletable` và `delete_blocker`.
- **Token cũ của identity đã xoá vẫn bị từ chối.** Lệnh xoá giữ lại digest của các token đã thu hồi, nên file token còn sót hoặc được khôi phục không bao giờ được chấp nhận lại; file đó cũng không xung đột với identity mới cấp cùng ID, nên broker vẫn khởi động được.

Không có migration. Tương thích: không đổi, ngoài route và trường mới. `channel.py` và các adapter không đổi: không cần kết nối lại watcher, không cần khởi động lại adapter.

## 0.22.0 (mật khẩu và tab Identities)

Người dùng đăng nhập bằng ID và mật khẩu; token chỉ còn cho máy ([Đăng nhập, mật khẩu và tab Identities](docs/guide/identities.vi.md#mật-khẩu)). Migration 21 thêm `identities.password_hash` và `identities.password_changed_at`.

- **Đăng nhập bằng mật khẩu.** Trang đăng nhập dashboard và trang đồng ý OAuth (trang mà connector của claude.ai hoặc Claude Desktop mở ra) hỏi ID và mật khẩu, không còn nhận token dán vào. Dashboard nhận admin, trang đồng ý nhận coordinator. Mọi lần từ chối đều ghi "ID or password not accepted". Mật khẩu dài 8 đến 256 ký tự bất kỳ (đếm và so sánh ở dạng Unicode NFC, nên dấu dựng sẵn và dấu tổ hợp khớp nhau), lưu dạng hash argon2id, không bao giờ ghi log. Trang đồng ý cắt khoảng trắng quanh ID, không bao giờ cắt mật khẩu. 10 lần sai trong 15 phút cho một cặp (ID, địa chỉ client) thì cặp đó bị chặn 15 phút (429 kèm gợi ý thời gian thử lại), nên người lạ đoán một ID chỉ khoá chính địa chỉ của họ; giới hạn toàn cục mà 10 lần sai bất kỳ có thể kích hoạt đã bỏ. Admin đã đăng nhập đổi mật khẩu của mình từ menu tài khoản; việc này kết thúc các phiên dashboard khác và các grant OAuth tạo bằng mật khẩu của nó.
- **Tab Identities** (admin): mọi identity với role, nhãn, nguồn, trạng thái, mật khẩu (đã đặt hay chưa, và khi nào), có đang online không và các ticket đang mở. Thao tác: identity mới (token chỉ hiện một lần), rotate token, đặt hoặc đặt lại mật khẩu, reset session, revoke (xác nhận bằng cách gõ ID). Actor `--coordinator` không revoke hay rotate được, và admin cuối cùng không revoke được, như ở CLI. Mỗi thao tác là một sự kiện (`identity_issued`, `identity_rotated`, `identity_revoked`, `password_set`, `password_changed`) ghi admin thực hiện, không bao giờ ghi bí mật.
- **CLI.** `set-password <id> [--stdin]` đặt hoặc đặt lại mật khẩu của admin hay coordinator (kể cả actor `--coordinator`): nhập hai lần từ terminal không hiện chữ, hoặc dòng đầu của stdin. `add-admin` và `add-coordinator` nhận `--password` để đặt mật khẩu ban đầu. Worker không bao giờ có mật khẩu. Mật khẩu của coordinator do admin đặt (ở đây hoặc trên tab Identities) rồi trao cho người đó.
- **Worker không còn dùng trang đồng ý.** Worker kết nối bằng token qua adapter của nó (hoặc header `Authorization: Bearer` tĩnh trên `/mcp`); trang đồng ý từ chối worker và admin.
- **Rotate giữ các phiên đăng nhập bằng mật khẩu.** `rotate` (CLI hoặc tab) kết thúc những gì token cũ mở (bearer tĩnh, grant OAuth dựa trên token, pin) nhưng giữ các phiên dashboard và grant OAuth tạo bằng mật khẩu của identity. Đổi hoặc đặt lại mật khẩu kết thúc đúng những thứ đó; `revoke` kết thúc mọi thứ và xoá mật khẩu.
- **Phiên dashboard kết thúc khi triển khai.** Migration 21 xoá mọi phiên dashboard. Hãy chạy `set-password` cho admin trước khi broker mới khởi động, nếu không sẽ không ai đăng nhập được dashboard ([runbook](docs/deploy/2026-12-22-passwords-identities.md)). Grant của connector tạo bằng cách dán token trước bản này vẫn dùng được cho tới khi token đó bị rotate.
- **Địa chỉ client sau `serve --socket`.** Trên Unix socket, client là `CF-Connecting-IP` của proxy khi đó là địa chỉ IP, nếu không thì là mục `X-Forwarded-For` hợp lệ ngoài cùng bên phải không phải `--trusted-proxy` (mục sai định dạng bị bỏ qua). Giới hạn tốc độ theo địa chỉ của các thao tác ghi công khai và giới hạn lần sai mật khẩu dùng địa chỉ này. Proxy phải tự đặt hoặc xoá `CF-Connecting-IP`. Request không xác định được địa chỉ thì không có giới hạn lần sai mật khẩu, chỉ có giới hạn toàn cục số thao tác đang chạy (8 thao tác ghi công khai cùng lúc); broker ghi log điều này một lần cho mỗi trang.

Tương thích giao thức: `/v1/*`, bearer tĩnh trên `/mcp`, token của worker, CI và app không đổi. `channel.py` và các adapter không đổi: không cần kết nối lại watcher hay khởi động lại adapter.

## 0.21.1 (dọn branch)

- **Quy tắc dọn branch:** (quy tắc của chủ, 21/12) hướng dẫn cho worker (`/mcp`, `channel.py` và adapter Claude, Codex, Gemini/agy): đầu mỗi ticket chạy `git fetch --prune` rồi xoá các branch local có upstream đã mất cùng worktree của chúng; ticket merge hoặc integration, sau khi đã push merge, kết thúc bằng việc xoá từng branch wip đã merge trên remote và local và xoá worktree của nó. Không bao giờ xoá `main`, `master`, `production` hay `runtime`, branch hoặc worktree còn commit chưa merge hay chưa push, `~/ctc-runtime`, hay đường dẫn nào một service đang dùng; khi không chắc thì liệt kê trong báo cáo thay vì xoá. Hướng dẫn cho coordinator (`/mcp` và `channel.py`): mọi ticket merge hoặc integration phải kết thúc bằng việc xoá đó (ghi rõ trong nội dung ticket), và branch đã merge mà chưa xoá thì đưa vào ticket integration kế tiếp.

Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp`. Khởi động lại các unit worker để adapter nhận hướng dẫn mới.

## 0.21.0 (multi-coordinator, đợt 1)

Broker phục vụ nhiều coordinator và một admin ([Nhiều coordinator và admin](docs/guide/identities.vi.md#các-vai)); migration 20 thêm bảng `identities`, cột `tickets.owner` và `ticket_leases.repo`.
- **`channel.py`:** `assign_task` nhận thêm `repo` tùy chọn (`o/n` hoặc URL git của nó), và hướng dẫn cho coordinator yêu cầu gửi nó mỗi khi có `paths`: lease tính theo từng repository. `set_worker_model` không còn trong bộ tool của coordinator (chỉ admin); với từng ticket thì dùng `tier`, `model` và `effort`. Các văn bản nói "coordinator sở hữu ticket này" thay cho "master".
- **Broker:** mỗi coordinator chỉ thấy và điều khiển ticket của chính mình (ticket của chủ khác trả 404); kết quả, câu hỏi và ghi chú đi tới chủ của ticket; `/mcp` từ xa cho coordinator tool `inbox`; dashboard chỉ đăng nhập bằng token admin.
- **Adapter:** worker Claude, Codex và Gemini/agy nhận chat từ mọi coordinator, và lời nhắn steer ghi rõ người gửi.
- **Thay đổi trên giao thức:** `continue_of` không tồn tại giờ trả 404 thay vì 400, để không phân biệt được ticket của chủ khác với ticket không có.

Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp` (trường `repo`). Khởi động lại các unit worker để chúng nhận chat từ mọi coordinator.

## 0.20.0 (cs-m0: file của ticket và credential cho app)

- **File của ticket.** Ticket có thể mang file đầu vào cho agent và trả file đầu ra cho người tạo. File được lưu một lần trên đĩa của broker theo SHA-256 (`serve --files-dir PATH`, mặc định `ticket-files` cạnh `--database-url-file`) và được đánh chỉ mục trong PostgreSQL (migration 19: `tickets.creator`, bảng `ticket_files`). Kiểu file lấy từ magic bytes, không bao giờ từ tên: PNG, JPEG, WebP hoặc JSON (nếu không: 415); tên `^[A-Za-z0-9._-]{1,120}$`, không bắt đầu bằng dấu chấm (nếu không: 400); 15 MB mỗi file, tối đa 24 file và 120 MB mỗi ticket và mỗi chiều (nếu không: 413). Người tạo stage file bằng `POST /api/files?name=NAME` (body thô; upload chưa gắn hết hạn sau 24 giờ) và gắn tối đa 8 ID đã stage bằng `files` trong `assign_task` (`/mcp`, Code Mode, `channel.py`) hoặc `POST /api/tickets`. Tải về: `GET /api/tickets/<id>/files[/<file>]` (với kiểu đã lưu và `nosniff`). Worker dùng `GET /v1/tickets/<id>/files?direction=in`, `GET /v1/tickets/<id>/files/<file>` và `POST /v1/tickets/<id>/files?name=NAME` (chỉ ticket đang chạy; cùng tên thì thay bản trước). Mỗi upload phát ngay một sự kiện `ticket_file` trên `/api/stream`, trước khi ticket kết thúc. Ticket tạo không có `files` hoạt động như trước.
- **Đồng bộ file ở adapter.** Adapter Claude, Codex và Gemini/agy (ngoài sandbox của agent) ghi file đầu vào vào `.ticket-files/<ticket>/in` trong checkout của worker, bảo agent ghi đầu ra vào `.ticket-files/<ticket>/out` khi ticket có đầu vào hoặc có dòng `FILES: out`, upload mỗi file đầu ra khi file không đổi qua hai lần poll, và xoá thư mục khi ticket kết thúc. Bản sao trong `~/.codex/generated_images` của Codex và `~/.gemini/antigravity-cli/brain` của agy tạo trong lúc chạy ticket cũng bị xoá. Mỗi lần truyền file thử lại tối đa 3 lần khi lỗi mạng, hết thời gian, 5xx, 408 hoặc 429. Khi ticket kết thúc, adapter chờ tối đa 60 giây để các file đầu ra ổn định và upload xong; nếu có file không upload được (sai loại hoặc quá cỡ, hoặc hết lượt thử lại) thì ticket được báo failed với `Could not upload ticket outputs: NAME (reason), ... Files retained in .ticket-files/<ticket>.`, và thư mục cùng các bản sao của công cụ được giữ lại. Với broker chưa có endpoint file (HTTP 404), ticket chạy với prompt gốc, trừ khi ticket có file hoặc dòng `FILES: out`: khi đó ticket failed với `Could not list ticket inputs: ...`.
- **Credential cho app.** `ticket-broker-ts add-app NAME --keys KEYS --workers a,b` in ra token Bearer `app_...` một lần (`<keys>/NAME.token` và `NAME.app.json`, mode 600; nạp khi broker khởi động). App chỉ được dùng `POST /api/files`, `POST /api/tickets`, `GET /api/tickets?goal=`, `GET /api/tickets/<id>[/files[/<file>]]`, `POST /api/tickets/<id>/cancel`, `GET /api/goals`, `GET /api/app/workers` và `GET /api/stream`, tất cả trên listener chính của broker. App chỉ giao cho các worker trong danh sách, ID ticket và goal bắt đầu bằng `NAME-`, và chỉ thấy ticket, file, goal và sự kiện của chính nó: mọi thứ khác là 404. Ticket của app xếp hàng như ticket thường, được acknowledge khi kết thúc và không bao giờ báo hay đánh thức coordinator (không có sự kiện kết quả, không có thông báo Telegram). Dashboard hiển thị file của ticket và nhóm các goal của app.

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật (trường `files`). File của ticket và app có hiệu lực khi broker khởi động lại; đồng bộ file ở adapter khi các unit worker khởi động lại.

## 0.19.1 (td-hard)

- **search_tickets của worker chỉ tìm ticket đã kết thúc** (done, failed, cancelled), của bất kỳ worker nào; coordinator vẫn tìm trên mọi ticket. Query và limit được kiểm tra trước khi gọi broker (2..200 điểm mã, không có NUL; limit 1..10), và lỗi từ chối của broker trả về dạng `search_tickets refused (<status>): ...`.
- **Thời hạn tìm kiếm và giới hạn mỗi batch.** Câu truy vấn tìm kiếm chạy với statement timeout tối đa 1,5 giây (giữ nguyên timeout ngắn hơn nếu đã có), chỉ áp dụng cho chính câu đó: trên pool thì trong một transaction riêng, trong batch Code Mode thì đặt cục bộ rồi trả lại ngay sau đó, để Code Mode còn thời gian trong ngân sách 2 giây của batch. Tìm kiếm quá hạn báo lỗi "search_tickets took over 1.5 s; use a longer, more specific query". Một batch Code Mode gọi `search_tickets` tối đa 3 lần: lần thứ 4 bị từ chối bằng một lỗi 400 bắt được ("At most 3 search_tickets calls per Code Mode batch"); phần còn lại của batch vẫn chạy, và batch chỉ thất bại khi script không bắt lỗi đó.
- **Token theo từng lần gọi API của worker Claude.** stream-json của Claude Code in các dòng assistant với `stop_reason: null`, nên 0.19.0 gần như không gửi gì theo từng tin nhắn và mục ngữ cảnh trung bình mỗi lần gọi trên tab Usage trống với worker Claude. Giờ worker gửi một dòng token cho mỗi lần gọi API (gộp các dòng cùng message id), phần còn lại vẫn lấy từ `modelUsage` của phiên, nên tổng không đổi. "Avg context per call" có số liệu cho các phiên Claude bắt đầu sau khi deploy; phiên cũ chỉ có dòng phần còn lại.
- **Bỏ thêm các biến ghi đè compact.** Ngoài `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, worker Claude giờ bỏ cả `DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT` và `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` khỏi môi trường phiên ở chế độ `--no-sandbox`, vì mỗi biến sẽ tắt hoặc dời ngưỡng compact (môi trường theo allow-list của sandbox vốn không truyền chúng).

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật. Thay đổi tìm kiếm có hiệu lực khi broker khởi động lại; dòng token theo lần gọi và việc bỏ biến có hiệu lực khi các unit worker Claude khởi động lại.

## 0.19.0 (token-diet)

Worker đọc lại toàn bộ context ở mỗi lần gọi API, nên phiên được giữ ngắn hơn:
- **Ngưỡng compact.** Phiên ticket Claude compact ở 150000 token: worker ghi `autoCompactWindow` vào `settings.json` của chính nó (`TICKET_CLAUDE_AUTOCOMPACT_WINDOW`, 100000..1000000) và bỏ `CLAUDE_CODE_AUTO_COMPACT_WINDOW` khỏi môi trường của phiên, vì biến này ghi đè cài đặt. Thread Codex nhận `model_auto_compact_token_limit` (`TICKET_CODEX_AUTOCOMPACT`, cùng mặc định và khoảng) trong cấu hình thread. Phiên agy/Gemini không đổi. Xem [Kích thước context](docs/guide/workers.vi.md#kích-thước-context).
- **Lời dặn EXPLORE.** Worker Claude, Codex và agy nhận cùng một quy tắc khám phá (`EXPLORE_POLICY` trong `ts/worker-policy.ts`): đọc `CODEMAP.md` trước nếu repo có, tìm trong các ticket cũ trước khi khám phá, giới hạn output của lệnh, và giao tìm kiếm rộng cho một subagent rẻ chỉ trả về kết luận. `CODEMAP.md` là bản đồ mã của repo.
- **search_tickets** `{query, limit?}` (coordinator: `/mcp`, Code Mode và `channel.py`; worker: qua ask relay hoặc bridge của nó, với Codex là dynamic tool) tìm ticket cũ theo chuỗi con không phân biệt hoa thường trong id, nội dung hoặc kết quả, trả tối đa `limit` (1..10, mặc định 10) kết quả, mới nhất trước, mỗi kết quả có đoạn trích tối đa 200 ký tự. Worker tìm trên mọi ticket, không chỉ ticket của mình (0.19.1: chỉ ticket đã kết thúc).
- **Số liệu context trên Usage.** Tab Usage của dashboard có thêm thẻ "Context per call & per ticket" theo từng actor: số lần gọi API, context trung bình mỗi lần gọi (input + cache read + cache write) và token input mỗi ticket.
- **tools/tok.py** kiểm toán transcript phiên của worker Claude: input theo loại (prompt nền, khám phá, test, ...), context đỉnh và tỉ lệ input của các phiên vượt 150000 token, trong một khoảng ngày (xem [tools/README.md](tools/README.md), tiếng Anh).

Kết nối lại watcher một lần bằng `/mcp` sau khi cập nhật. Worker chỉ nhận lời dặn và cài đặt compact mới sau khi unit của nó khởi động lại.

## 0.18.0

`assign_task` nhận thêm `goal` (1 đến 64 ký tự A-Z, a-z, 0-9, '.', '_', '-', ví dụ `g28`) và `size` (S, M hoặc L, kích thước dự kiến dùng cho ước lượng, độc lập với tier), đều tùy chọn; `get_task` và `list_tasks` hiển thị chúng. Tab Tickets của dashboard có dải theo từng goal (done/total, thời gian còn lại và 'done around HH:MM', số ticket thêm sau khi goal bắt đầu), thanh tiến độ và thời gian còn lại trên mỗi ticket đang chạy (overtime khi vượt p80), ước lượng cho ticket queued và blocked, và bộ lọc theo goal. Ước lượng lấy từ các ticket done trong 14 ngày gần nhất theo size và loại worker. Ticket không có goal vẫn được nhóm theo ID dạng `g28-1`; client cũ không gửi hai trường này vẫn hoạt động.

## 0.17.0

Tier và model theo từng ticket giờ áp dụng cho worker agy (Antigravity): bảng tier có hàng agy (S gemini-4-neon medium, M high, L xhigh), `assign_task` nhận model và effort agy tường minh từ danh sách cho phép (gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, claude-opus-5-5, claude-sonnet-5-5; xhigh chỉ cho gemini-4-*), và `set_worker_model` cho phép gemini-4-neon medium hoặc high và claude-sonnet-5-5 high trên worker agy.

## 0.17.1

Chính sách file của worker giờ cho phép đọc và ghi auto-memory Claude của chính worker dưới CLAUDE_CONFIG_DIR; nội dung ticket và chỉ dẫn của coordinator luôn thắng memory, memory không bao giờ chứa bí mật, còn file token, thư mục của actor khác, ~/.claude và phần còn lại của ~/.ticket-channel vẫn bị cấm.

## 0.16.0

Coordinator có thể lên kế hoạch cho cả một goal trong một `execute`: `assign_task` nhận `depends_on` (ticket bị chặn cho đến khi các ticket phụ thuộc hoàn tất; một ticket phụ thuộc thất bại hoặc bị hủy sẽ hủy các ticket phụ thuộc vào nó). Công cụ mới `ci_status` đọc kết quả CI của một nhánh wip. Worker chờ các tác vụ nền xong rồi mới gửi báo cáo cuối.

## 0.15.0

Hướng dẫn cho worker và coordinator hiện tuân theo các quy tắc R12–R14 của chủ sở hữu.

## 0.14.2

Coordinator có thể dùng `message_ticket` để báo thay đổi phạm vi hoặc nhắc thời hạn cho worker đang xử lý ticket. Người vận hành thấy ghi chú trên dashboard.

## 0.14.1

Hướng dẫn cho worker của `/mcp` và `channel.py` thêm quy tắc truy cập tệp (`FILES_POLICY`: không bao giờ đọc `~/.codex` ngoại trừ nội dung skill và plugin đã cài, không bao giờ đọc `~/.claude` hay `~/.ticket-channel`; một skill không bao giờ mở rộng phạm vi ticket), và schema `set_session` của `/mcp` trên broker liệt kê tham số tùy chọn `if_unset` (chỉ ghi khi chưa có session nào được ghi). Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp`.

## 0.14.0

Tiếp tục ticket (Goal 15): `assign_task` nhận `continue_of` (xem [Tiếp tục ticket (Goal 15)](docs/guide/coordinators.vi.md#tiếp-tục-một-ticket)), hướng dẫn cho coordinator yêu cầu giao vòng sửa sau review hoặc sau tích hợp cho cùng worker với `continue_of`, và hướng dẫn cho worker của `/mcp` và `channel.py` yêu cầu tự review đối kháng diff của mình trước khi báo done khi ticket thay đổi code (quy tắc R2 của chủ sở hữu; các adapter headless nhận cùng quy tắc riêng). Sau khi cập nhật, kết nối lại watcher một lần bằng `/mcp`.

## 0.13.0

Lỗi từ chối trong Code Mode bắt được: trong `execute`, một lần gọi bị broker từ chối (4xx) ném ra một Error có `status` và `message` mà script có thể bắt, và chỉ lần gọi đó bị hoàn tác; lỗi không được bắt vẫn hoàn tác toàn bộ batch (mô tả của `execute` ghi rõ điều này, xem [Code Mode](docs/guide/coordinators.vi.md#code-mode)). Phát hành cùng read pin của broker (một thao tác đọc thuần từ session broker chưa ghi nhớ vẫn được trả lời khi hàng đợi ghi đầy) và kết quả relay `ask_master` chỉ còn văn bản (agent của worker giờ đọc được nội dung câu trả lời của master, không chỉ mã câu hỏi).

## 0.12.0

Mức model (tier) cho `assign_task` (`tier`, cùng `model` và `effort` tùy chọn); tool `set_worker_model` cho coordinator (từ 0.21.0 chỉ admin); câu hỏi của worker (`ask_master`) được đẩy tới coordinator và trả lời bằng `answer_question`; và bản sửa escape của channel: mọi giá trị mà thông báo lấy từ một sự kiện đều được đặt trong chuỗi JSON, với `<`, `>` và `&` viết thành escape JSON, nên không văn bản nào đóng được thẻ `<channel>` của Claude Code.
