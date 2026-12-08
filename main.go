package main

import (
	"embed"
	"fmt"
	"io/fs"
	"log"
	"maildebug/api"
	"maildebug/events"
	"maildebug/mcpserver"
	"maildebug/session"
	"maildebug/storage"
	"maildebug/types"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/emersion/go-smtp"
	"github.com/joho/godotenv"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/uptrace/bunrouter"
	"github.com/uptrace/bunrouter/extra/reqlog"
)

const envPrefix = "MAILDEBUG_"

//go:embed ui/dist
var embeddedFiles embed.FS

var config types.Config

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(envPrefix + key); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if v := os.Getenv(envPrefix + key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func envInt64(key string, fallback int64) int64 {
	if v := os.Getenv(envPrefix + key); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	if v := os.Getenv(envPrefix + key); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return fallback
}

func loadConfig() {
	appEnv := envOrDefault("ENV", "development")

	// Load in priority order: godotenv won't overwrite existing keys,
	// so higher-priority files must come first.
	envFiles := []string{
		"maildebug.env." + appEnv + ".local",
		"maildebug.env.local",
		"maildebug.env." + appEnv,
		"maildebug.env",
		".env." + appEnv + ".local",
		".env.local",
		".env." + appEnv,
		".env",
	}

	var filesToLoad []string
	for _, f := range envFiles {
		if _, err := os.Stat(f); err == nil {
			filesToLoad = append(filesToLoad, f)
		}
	}
	if len(filesToLoad) > 0 {
		godotenv.Load(filesToLoad...)
	}

	config = types.Config{
		SMTPPort:          envOrDefault("SMTP_PORT", "1025"),
		Username:          envOrDefault("USERNAME", "username"),
		Password:          envOrDefault("PASSWORD", "password"),
		APIPort:           envOrDefault("API_PORT", "8100"),
		DbName:            envOrDefault("DB_NAME", "mail.bolt"),
		DataDir:           envOrDefault("DATA", "data"),
		Domain:            envOrDefault("DOMAIN", "localhost"),
		ReadTimeout:       envInt("READ_TIMEOUT", 10),
		WriteTimeout:      envInt("WRITE_TIMEOUT", 10),
		MaxMessageBytes:   envInt64("MAX_MESSAGE_BYTES", 26214400),
		MaxRecipients:     envInt("MAX_RECIPIENTS", 50),
		MaxLineLength:     envInt("MAX_LINE_LENGTH", 1048576),
		AllowInsecureAuth: envBool("ALLOW_INSECURE_AUTH", true),
		SpamAssassin:      envOrDefault("SPAMASSASSIN", ""),
		RetentionDays:     envInt("RETENTION_DAYS", 0),
	}
}

func main() {
	loadConfig()

	storage := storage.NewStorage(config.DataDir)

	hub := events.NewHub()

	api := api.NewApi(storage, hub, config.SpamAssassin)

	if err := storage.Init(config.DbName); err != nil {
		log.Fatal("Opening db: ", err)
	}
	defer storage.Close()

	s := smtp.NewServer(session.NewBackend(config.Username, config.Password, func(data *types.MailData, raw []byte) error {
		if err := os.WriteFile(storage.RawPath(data.Id), raw, 0644); err != nil {
			log.Printf("write raw message %s: %v", data.Id, err)
			return fmt.Errorf("persist raw message: %w", err)
		}
		if err := storage.SaveMessage(data); err != nil {
			log.Printf("save message %s: %v", data.Id, err)
			return fmt.Errorf("persist message record: %w", err)
		}
		log.Println("message saved", data.Id, data.MessageId)
		hub.Publish(events.Event{
			Type:    "message",
			ID:      data.Id,
			From:    data.FromFormatted,
			Subject: data.Subject,
			Date:    data.Date.Format(time.RFC3339),
		})
		return nil
	}))

	s.Addr = ":" + config.SMTPPort
	s.Domain = config.Domain
	s.ReadTimeout = time.Duration(config.ReadTimeout) * time.Second
	s.WriteTimeout = time.Duration(config.WriteTimeout) * time.Second
	s.MaxMessageBytes = config.MaxMessageBytes
	s.MaxRecipients = config.MaxRecipients
	s.MaxLineLength = config.MaxLineLength
	s.AllowInsecureAuth = config.AllowInsecureAuth

	router := bunrouter.New(
		bunrouter.Use(reqlog.NewMiddleware(
			reqlog.FromEnv("BUNDEBUG"),
		)),
	).Compat()

	distFS, err := fs.Sub(embeddedFiles, "ui/dist")
	if err != nil {
		log.Fatal("Embedding ui/dist: ", err)
	}

	fileServer := http.FileServer(http.FS(distFS))

	router.GET("/assets/*path", func(w http.ResponseWriter, r *http.Request) {
		http.StripPrefix("/", fileServer).ServeHTTP(w, r)
	})

	router.GET("/", func(w http.ResponseWriter, r *http.Request) {
		http.StripPrefix("/", fileServer).ServeHTTP(w, r)
	})

	router.OPTIONS("/*p", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "*")
		w.WriteHeader(http.StatusOK)
	})

	router.GET("/.well-known/appspecific/com.chrome.devtools.json", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	router.GET("/events", api.EventsHandler)
	router.GET("/messages", api.LoadMessagesHandler)
	router.GET("/messages/:id", api.LoadMessageHandler)
	router.GET("/messages/:id/raw", api.RawMessageHandler)
	router.GET("/messages/:id/checks", api.ChecksHandler)
	router.GET("/messages/:id/link-check", api.LinkCheckHandler)
	router.GET("/messages/:id/spam-check", api.SpamCheckHandler)
	router.GET("/messages/:id/attachments/:index", api.LoadMessagesAttachment)
	router.POST("/messages/:id/read", api.MarkReadHandler)
	router.DELETE("/messages/:id", api.DeleteMessageHandler)
	router.DELETE("/messages", api.DeleteMessagesHandler)

	// MCP server (Streamable HTTP) so LLMs/agents can verify captured emails.
	mcpServer := mcpserver.New(storage)
	mcpHandler := mcp.NewStreamableHTTPHandler(
		func(_ *http.Request) *mcp.Server { return mcpServer },
		nil,
	)
	router.GET("/mcp", mcpHandler.ServeHTTP)
	router.POST("/mcp", mcpHandler.ServeHTTP)
	router.DELETE("/mcp", mcpHandler.ServeHTTP)

	if config.RetentionDays > 0 {
		go pruneLoop(storage, config.RetentionDays)
	}

	go listenSmtp(s)

	log.Println("Starting API server at", config.APIPort)
	log.Fatal(http.ListenAndServe(":"+config.APIPort, router))
}

// pruneLoop enforces MAILDEBUG_RETENTION_DAYS: once at start, then hourly. A
// long-running catcher fed by a busy environment otherwise grows until listing
// it runs the process out of memory.
func pruneLoop(store *storage.Storage, days int) {
	sweep := func() {
		cutoff := time.Now().AddDate(0, 0, -days)
		deleted, err := store.PruneOlderThan(cutoff)
		if err != nil {
			log.Printf("retention: pruning mail older than %d days: %v", days, err)
			return
		}
		if deleted > 0 {
			log.Printf("retention: deleted %d messages older than %d days", deleted, days)
		}
	}
	sweep()
	for range time.Tick(time.Hour) {
		sweep()
	}
}

func listenSmtp(s *smtp.Server) {
	log.Println("Starting SMTP server at", s.Addr)
	if err := s.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
