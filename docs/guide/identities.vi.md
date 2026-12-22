# Identity và đăng nhập

[English](identities.md) · Tiếng Việt · [README](../../README.vi.md)

Ai kết nối vào broker cũng có một ID và một vai; cặp đó gọi là *identity*. Người dùng đăng nhập bằng ID và mật khẩu; máy dùng token.

- [Các vai](#các-vai)
- [Identity nằm ở đâu](#identity-nằm-ở-đâu)
- [Mật khẩu](#mật-khẩu)
- [Đăng nhập sai](#đăng-nhập-sai)
- [Tab Identities](#tab-identities)
- [Dòng lệnh](#dòng-lệnh)
- [Đổi token, thu hồi và xoá](#đổi-token-thu-hồi-và-xoá)
- [Phiên và ghim](#phiên-và-ghim)
- [Đổi tên coordinator](#đổi-tên-coordinator)
- [Token và OAuth cho máy](#token-và-oauth-cho-máy)

## Các vai

| Vai | Ai | Được làm gì |
|---|---|---|
| Admin | người sở hữu hoặc vận hành hệ thống | đăng nhập dashboard bằng ID và mật khẩu; xem và thao tác trên mọi ticket; mặc định của worker (thẻ Workers), cài đặt, thông báo, reset phiên; cấp, đổi và thu hồi identity, đặt mật khẩu cho chúng (CLI hoặc tab Identities) |
| Coordinator | mỗi người hoặc mỗi client một coordinator | giao việc cho mọi worker; chỉ thấy và điều khiển ticket của mình; nhận kết quả, câu hỏi và ghi chú của ticket của mình |
| Worker | chương trình chạy AI | nhận, làm, báo cáo; những gì nó gửi được định tuyến theo ticket |

Bộ hướng dẫn này cũng gọi admin là *người vận hành*. Admin không phải coordinator: admin chỉ làm việc trên dashboard, không kết nối được vào `/mcp` hay claude.ai. (Token in ra cho admin không mở được gì; mật khẩu mới là thứ cần dùng.) Coordinator chưa đăng nhập được dashboard.

Worker đang làm ticket của coordinator này có thể đọc file của coordinator khác (chấp nhận: không có sandbox theo identity).

## Identity nằm ở đâu

- **File token** trong thư mục khóa: coordinator đầu tiên (ID của `--coordinator`, mặc định `A`) và các worker tạo bằng `init` hoặc `add-worker`. Broker đọc chúng khi khởi động.
- **Database:** admin, các coordinator khác, và worker tạo ở tab Identities. Broker đang chạy áp dụng thay đổi ngay (`LISTEN identities_changed`), không cần khởi động lại.
- **Cấu hình OAuth**, nếu bạn dùng [nhà cung cấp OAuth của mình](#oauth-client-credentials).

ID gồm 1 đến 64 chữ cái, chữ số, dấu chấm, gạch ngang hoặc gạch dưới, và bắt đầu bằng chữ cái hoặc chữ số.

## Mật khẩu

- **Ai có mật khẩu.** Admin và coordinator có thể có (kể cả actor `--coordinator`); worker thì không bao giờ. Mật khẩu dài 8 đến 256 ký tự bất kỳ, không bị cắt khoảng trắng, lưu dạng hash argon2id và không bao giờ ghi log. Mật khẩu được chuẩn hoá Unicode NFC trước khi băm và trước mỗi lần kiểm tra (độ dài tính sau bước này), nên một passphrase tiếng Việt gõ dấu dựng sẵn hay dấu tổ hợp vẫn là cùng một mật khẩu. Identity chưa có mật khẩu thì không đăng nhập được ở trang nào.
- **Dùng ở đâu.** Trang đăng nhập dashboard nhận **admin**; trang đồng ý OAuth mà connector của claude.ai hay Claude Desktop mở ra nhận **coordinator**. Cả hai trang không nhận token dán vào, và worker không dùng trang đồng ý (worker kết nối bằng token qua adapter). Mọi lần từ chối (ID không có, sai mật khẩu, chưa có mật khẩu, đã thu hồi, vai mà trang không nhận) đều ghi giống nhau: "ID or password not accepted".
- **Mật khẩu đầu tiên và khôi phục** làm bằng CLI trên máy chạy broker, cách này luôn dùng được: `set-password <id>` (các cờ xem [bên dưới](#dòng-lệnh)) đọc mật khẩu hai lần từ terminal không hiện chữ, hoặc dòng đầu của stdin với `--stdin`. `add-admin` và `add-coordinator` nhận `--password` để đặt mật khẩu lúc tạo. Admin bị khoá ngoài cũng khôi phục theo cách này.
- **Coordinator có mật khẩu thế nào.** Admin đặt (tab Identities, **Set password**, hoặc `set-password <id>`) rồi trao cho người đó; người đó kết nối claude.ai bằng ID của coordinator và mật khẩu ấy. Coordinator chưa đăng nhập dashboard được nên không tự đổi mật khẩu; hãy nhờ admin đặt lại.
- **Tự đổi mật khẩu.** Admin đã đăng nhập mở **Change password** trên thanh trên cùng (mật khẩu hiện tại, mật khẩu mới hai lần). Việc này kết thúc các phiên dashboard khác và grant OAuth tạo bằng mật khẩu của admin đó; phiên hiện tại vẫn giữ.
- **Cái gì kết thúc cái gì.** Đổi hoặc đặt lại mật khẩu kết thúc các phiên dashboard và grant OAuth tạo bằng mật khẩu của identity. `rotate` kết thúc quyền của token (bearer tĩnh, grant OAuth dựa trên token, ghim) và giữ các đăng nhập bằng mật khẩu đó. `revoke` kết thúc mọi thứ và xoá mật khẩu; một lần `rotate` sau đó đưa identity trở lại thì nó không có mật khẩu cho tới khi được đặt lại. Grant của connector tạo bằng cách dán token trước 0.22.0 vẫn dùng được cho tới khi token đó bị rotate.

Token vẫn dành cho máy: adapter của worker, watcher của actor `--coordinator`, CI, app, và client MCP gửi header `Authorization: Bearer` cố định.

## Đăng nhập sai

10 lần sai trong 15 phút cho một cặp (ID, địa chỉ client) thì cặp đó bị chặn 15 phút (429 kèm gợi ý thời gian thử lại), tính chung cho cả hai trang. Người lạ đoán một ID chỉ khoá chính địa chỉ của họ, không bao giờ khoá người dùng. Giới hạn này nằm trong bộ nhớ (khởi động lại thì xoá), và đặt hoặc đặt lại mật khẩu của ID cũng xoá nó.

Ngoài ra còn cổng của các thao tác ghi công khai: tối đa 8 cùng lúc trên toàn broker, kèm giới hạn tốc độ theo địa chỉ. Việc kiểm tra argon2 chạy bên trong giới hạn đó, nên một đợt dồn dập thử đăng nhập có thể khiến mọi người phải chờ hoặc nhận 429 khi nó còn kéo dài, nhưng không khoá được ai. Giới hạn số thao tác đang chạy này dùng chung với `/oauth/token`, nên một đợt như vậy cũng có thể làm chậm việc đổi code và làm mới token của connector (429 cho tới khi đợt đó qua; access token đã cấp vẫn dùng được). Địa chỉ client được xác định như ở mục [Đứng sau reverse proxy](install.vi.md#đứng-sau-reverse-proxy).

## Tab Identities

Tab **Identities** của dashboard hiển thị một bảng mọi identity với role, nhãn, nguồn (file, db, oauth-config), trạng thái, mật khẩu (đã đặt hay chưa, và đổi lúc nào), có đang online không (phiên được ghim, lần thấy cuối) và các ticket đang mở. Các thao tác:

- **New identity**: role, ID, nhãn và mật khẩu tùy chọn. Token chỉ hiện một lần, kèm nút copy.
- **Rotate token**: token mới, chỉ hiện một lần.
- **Set password** và **Reset session**.
- **Revoke**, xác nhận bằng cách gõ ID.
- **Delete…** cho identity đã thu hồi mà chưa có lịch sử ([bên dưới](#đổi-token-thu-hồi-và-xoá)).

Mỗi thao tác là một sự kiện (`identity_issued`, `identity_rotated`, `identity_revoked`, `identity_deleted`, `password_set`, `password_changed`) ghi admin thực hiện (`cli` với CLI), không bao giờ ghi bí mật.

Để thêm một người: tạo coordinator kèm mật khẩu, rồi gửi cho người đó ID, mật khẩu và URL `https://<host>/mcp` ([các bước trên claude.ai](coordinators.vi.md#mcp-từ-xa-claudeai-và-client-khác)).

## Dòng lệnh

Các thao tác đó cũng làm được trên máy chạy broker. Các lệnh nhận `--keys`, `--oauth-config` và `--coordinator` giống `serve` (để so ID với các actor file) cùng URL database; mỗi lệnh chạy migration trước, không ghi gì vào `<keys>`, và in token mới đúng một lần.

Với Docker (`TICKET_COORDINATOR` lấy từ `.env`):

```bash
docker compose run --rm broker set-password owner --keys /data/keys --database-url-file /data/database-url
```

Khi cài trực tiếp:

```bash
# các cờ của serve (thêm --oauth-config <đường dẫn> vào mỗi lệnh nếu serve có cờ này); chạy được trong bash và zsh
KEYS="$HOME/.ticket-channel"
DBURL="$HOME/.ticket-channel/database-url"
(umask 077; bun ts/broker.ts add-admin owner --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/owner.admin-token)                          # một admin (thêm --password để đặt mật khẩu luôn)
(umask 077; bun ts/broker.ts add-coordinator alice --label "Alice" --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # một coordinator (nhãn 1..40 ký tự)
(umask 077; bun ts/broker.ts rotate alice --keys "$KEYS" --coordinator master \
   --database-url-file "$DBURL" > ~/alice.token)                                # token mới cho cùng ID; ticket giữ nguyên
bun ts/broker.ts revoke alice --keys "$KEYS" --coordinator master --database-url-file "$DBURL"            # chấm dứt ngay
bun ts/broker.ts list-identities --keys "$KEYS" --coordinator master --database-url-file "$DBURL"
bun ts/broker.ts set-password owner --keys "$KEYS" --coordinator master --database-url-file "$DBURL"      # hỏi hai lần, không hiện chữ
```

Không bao giờ dán token vào chat, ticket hay log.

## Đổi token, thu hồi và xoá

- **Revoke** (thu hồi) chấm dứt mọi thứ identity đang giữ trong một transaction (token, mật khẩu, grant OAuth, phiên dashboard và ghim), rồi đóng các socket đang mở của nó.
- **Rotate** (đổi token) chấm dứt những gì token cũ mở (bearer tĩnh, grant OAuth dựa trên token và ghim) nhưng giữ các phiên dashboard và grant OAuth tạo bằng mật khẩu của identity. Lệnh này cũng dùng được cho worker có file token (file đó bị bỏ qua từ đó; tự xóa nó).
- **Delete** (`delete-identity <id>`) giải phóng ID. Chỉ xoá được identity đã thu hồi, được cấp trong database và chưa có lịch sử (không ticket, tin nhắn, sự kiện hay usage); nếu không, nút trên dashboard bị vô hiệu và hiện lý do.
- Actor `--coordinator` không thu hồi hay đổi token được, và admin cuối cùng không thu hồi được. ID trùng bị từ chối.
- Ticket của coordinator bị thu hồi vẫn giữ chủ; ticket đang chờ và đang chạy vẫn tiếp tục, và admin có thể ack, hủy hoặc giao lại chúng.
- **Thu hồi một worker.** Revoke không kết thúc ticket của worker, và worker đã bị thu hồi thì không dừng hay reset được nữa. Hãy để ticket đang chạy của nó xong (hoặc bấm Stop) và giao lại hoặc hủy các ticket đang chờ trước. Nếu nó bị thu hồi giữa chừng, `rotate` nó, bấm **Reset session** trên thẻ Workers (ticket đang chạy thất bại với "reset"), rồi thu hồi lại ([runbook](../deploy/2026-12-20-multi-coordinator-wave1.md#revoking-a-token), tiếng Anh).

## Phiên và ghim

Mỗi actor chỉ giữ một phiên. Watcher gửi `X-Ticket-Session` với id tạo một lần cho mỗi tiến trình, và broker ghim actor vào phiên đầu tiên. Tiến trình watcher khởi động lại sẽ bị từ chối (409) cho tới khi admin bấm **Reset session** trên dashboard (`POST /api/actors/<id>/reset-session`).

- **Reset ghim của coordinator.** Coordinator kết nối lại từ phiên khác nhận `<id> is pinned to another session; reset it from the dashboard`. Bấm **Reset session** trên dòng của nó ở tab Identities (gọi `POST /api/actors/<id>/reset-session`, trả `{ok: true, actor: "<id>", failed_tickets: []}`). `rotate <id>` cũng kết thúc ghim, kèm token mới.

Adapter của worker tự giải phóng ghim khi dừng sạch, nên không cần reset ([Dừng và mã thoát](workers.vi.md#dừng-khởi-động-lại-và-mã-thoát)).

## Đổi tên coordinator

`rename-actor` đổi một ID actor ở mọi bảng và trường sự kiện có lưu ID đó, trong một transaction, ví dụ đổi coordinator `A` thành `master`. Văn bản tự do như nội dung ticket và tin nhắn giữ nguyên. Hãy dừng broker trước: mỗi broker đang chạy giữ một advisory lock của PostgreSQL, và `rename-actor` từ chối khi lock đó đang bị giữ, khi còn client khác kết nối (trừ khi có `--ignore-other-connections`), khi không khóa được các bảng cần sửa trong 5 giây, khi schema của database không phải bản mà phiên bản broker này tạo ra (hãy chạy broker đó một lần để migrate rồi dừng nó), và khi ID mới đã có dữ liệu. Mã thoát là 0 khi đã đổi (hoặc không có gì để đổi, hoặc đã đổi từ trước), 1 khi từ chối hoặc lỗi, 2 khi dùng sai tham số. URL lấy từ `--database-url-file`, rồi `--database-url`, rồi `TICKET_DATABASE_URL`, rồi `DATABASE_URL`, và không bao giờ được in ra.

```bash
pg_dump --format=custom --file "tickets-$(date +%F).dump" "$(cat ~/.ticket-channel/database-url)"
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url --dry-run
bun run broker rename-actor --from A --to master --database-url-file ~/.ticket-channel/database-url
mv ~/.ticket-channel/A.token ~/.ticket-channel/master.token   # khóa của broker, giữ nguyên nội dung
bun run broker serve --keys ~/.ticket-channel --coordinator master --database-url-file ~/.ticket-channel/database-url
```

Sau đó đổi những thứ nằm ngoài database: mục `actors` trong cấu hình OAuth nếu có; trên máy coordinator là `~/.ticket-channel/A.token` và `A.account` (thành `master.*`); và `TICKET_ACTOR` cùng đường dẫn file token của watcher. Khởi động lại watcher, rồi bấm **Reset session** cho `master` nếu phiên được ghim là phiên watcher. Grant OAuth dựa trên token vẫn hoạt động vì nó gắn với khóa không đổi và các dòng của nó đã được đổi tên. Các đăng nhập bằng mật khẩu của actor bị đổi tên (phiên dashboard và grant OAuth tạo bằng mật khẩu) kết thúc vì chúng gắn với ID của nó: hãy đăng nhập lại.

## Token và OAuth cho máy

Phần này nói về kết nối từ watcher hoặc worker tới broker, không phải [đăng nhập trên claude.ai](coordinators.vi.md#mcp-từ-xa-claudeai-và-client-khác). Nó áp dụng cho request HTTP và bước bắt tay WebSocket. Cả token tĩnh và access token OAuth đều được gửi trong header `Authorization: Bearer`.

- **Bearer token tĩnh** (mặc định): token trong file token hoặc lấy từ **New identity**. Broker đọc các file của nó từ `--keys`; watcher hoặc worker đọc `~/.ticket-channel/<actor>.token` hoặc `TICKET_TOKEN_FILE`.
- **OAuth 2.0** từ nhà cung cấp của bạn, mô tả bên dưới. Watcher của plugin và worker Codex dùng được cách này.

### OAuth client credentials

Nhà cung cấp cần hỗ trợ grant **Client Credentials**, xác thực client bằng HTTP Basic và **introspection theo RFC 7662** qua HTTPS. Đăng ký một client ID riêng cho coordinator và cho từng worker. Thêm từng actor vào cấu hình OAuth và khởi động lại broker sau khi sửa. Cấp cho mỗi client quyền vào audience và scope của broker. Phản hồi introspection phải có `active`, `client_id`, `iss`, `aud`, `scope` và `exp`. Broker ngắt WebSocket khi token đã trình hết hạn; watcher tự lấy token mới và kết nối lại.

Trên máy broker, lưu một file JSON riêng tư như `~/.ticket-channel/broker-oauth.json`. Dùng URL, định danh và giá trị thật của nhà cung cấp.

```json
{
  "introspection_url": "https://id.example.com/oauth2/introspect",
  "client_id": "ticket-broker",
  "client_secret": "replace-with-broker-secret",
  "issuer": "https://id.example.com/",
  "audience": "https://tickets.example.com",
  "scope": "tickets",
  "cache_seconds": 5,
  "actors": {"master": "ticket-master", "review": "ticket-review"}
}
```

Kết quả introspection hợp lệ được lưu 5 giây theo mặc định, không bao giờ quá hạn của token. Đặt `cache_seconds` là `0` để tắt việc lưu này. WebSocket đang mở được kiểm tra ở lần kết nối sau, hoặc bị đóng khi token hết hạn.

Khởi động broker với `--oauth-config ~/.ticket-channel/broker-oauth.json`. Với Compose, đặt file dưới `data/` và thêm `--oauth-config /data/broker-oauth.json` vào lệnh của broker. Thêm `--keys ~/.ticket-channel` để nhận cả bearer token tĩnh. Chỉ dùng `--oauth-config` thì broker chỉ nhận OAuth.

Với mỗi watcher, lưu một file JSON riêng tư khác chứa thông tin của actor đó. Ví dụ cho `review`:

```json
{
  "token_url": "https://id.example.com/oauth2/token",
  "client_id": "ticket-review",
  "client_secret": "replace-with-worker-secret",
  "scope": "tickets",
  "audience": "https://tickets.example.com"
}
```

Bỏ trường `audience` (tùy chọn) nếu nhà cung cấp gắn audience lúc đăng ký và không nhận nó trong request lấy token. Đặt quyền file là `600` và để file ngoài repo. Mở phiên với `TICKET_OAUTH_CONFIG` trỏ tới file đó. Với bearer tĩnh, không đặt biến này mà dùng file token mặc định hoặc đặt `TICKET_TOKEN_FILE`.

```bash
TICKET_ACTOR=review TICKET_OAUTH_CONFIG="$HOME/.ticket-channel/review.oauth.json" \
  claude --dangerously-load-development-channels server:ticket-channel
```

[OAuth token introspection (RFC 7662)](https://www.rfc-editor.org/rfc/rfc7662) (tiếng Anh)
