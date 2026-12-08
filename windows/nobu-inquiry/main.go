package main

import (
	"embed"
	"log"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend
var assets embed.FS

func main() {
	app := NewApp()
	if err := wails.Run(&options.App{
		Title: "Nobu Inquiry Status", Width: 1120, Height: 760,
		MinWidth: 900, MinHeight: 620, Frameless: true,
		BackgroundColour:                 options.NewRGB(243, 243, 239),
		AssetServer:                      &assetserver.Options{Assets: assets},
		EnableDefaultContextMenu:         false,
		EnableFraudulentWebsiteDetection: false,
		OnStartup:                        app.startup, OnBeforeClose: app.beforeClose,
		Bind:    []interface{}{app},
		Windows: &windows.Options{DisableWindowIcon: true, DisablePinchZoom: true, IsZoomControlEnabled: false},
	}); err != nil {
		log.Fatal(err)
	}
}
