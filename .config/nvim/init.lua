-- Load LazyVim and plugins
require("config.lazy")

-- =========================================================
-- Clipboard
-- =========================================================

-- OrbStack provides these commands to access the macOS host clipboard directly.
vim.g.clipboard = {
  name = "OrbStack host clipboard",
  copy = {
    ["+"] = { "pbcopy" },
    ["*"] = { "pbcopy" },
  },
  paste = {
    ["+"] = { "pbpaste" },
    ["*"] = { "pbpaste" },
  },
  cache_enabled = 0,
}
vim.opt.clipboard = "unnamedplus"

-- Ensure ordinary yanks reach macOS even if Neovim's provider copy callback
-- is bypassed by another clipboard integration.
vim.api.nvim_create_autocmd("TextYankPost", {
  group = vim.api.nvim_create_augroup("OrbStackClipboard", { clear = true }),
  callback = function()
    local yank = vim.v.event
    if yank.operator ~= "y" or (yank.regname ~= "" and yank.regname ~= "+" and yank.regname ~= "*") then
      return
    end

    local text = table.concat(yank.regcontents or {}, "\n")
    vim.fn.system({ "pbcopy" }, text)
    if vim.v.shell_error ~= 0 then
      vim.notify("Could not copy yank to the macOS clipboard", vim.log.levels.ERROR)
    end
  end,
})

-- =========================================================
-- Mouse
-- =========================================================

vim.opt.mouse = "a"

-- =========================================================
-- Clangd / C++ LSP configuration for Ceph
-- =========================================================

local ceph_build = vim.fn.expand("~/ceph/build")

vim.lsp.config("clangd", {
  cmd = {
    "clangd",
    "--compile-commands-dir=" .. ceph_build,
  },

  filetypes = {
    "c",
    "cpp",
    "objc",
    "objcpp",
  },

  root_markers = {
    ".git",
  },
})

-- =========================================================
-- LSP keybindings
-- =========================================================

vim.api.nvim_create_autocmd("LspAttach", {
  group = vim.api.nvim_create_augroup("UserLspConfig", {
    clear = true,
  }),

  callback = function(ev)
    local opts = {
      buffer = ev.buf,
      silent = true,
    }

    -- Go to definition
    vim.keymap.set(
      "n",
      "gd",
      vim.lsp.buf.definition,
      vim.tbl_extend("force", opts, {
        desc = "Go to definition",
      })
    )

    -- Go to declaration
    vim.keymap.set(
      "n",
      "gD",
      vim.lsp.buf.declaration,
      vim.tbl_extend("force", opts, {
        desc = "Go to declaration",
      })
    )

    -- Go to implementation
    vim.keymap.set(
      "n",
      "gi",
      vim.lsp.buf.implementation,
      vim.tbl_extend("force", opts, {
        desc = "Go to implementation",
      })
    )

    -- Find references
    vim.keymap.set(
      "n",
      "gr",
      vim.lsp.buf.references,
      vim.tbl_extend("force", opts, {
        desc = "Find references",
      })
    )

    -- Hover documentation
    vim.keymap.set(
      "n",
      "K",
      vim.lsp.buf.hover,
      vim.tbl_extend("force", opts, {
        desc = "Hover documentation",
      })
    )

    -- Ctrl + left-click: Go to definition
    vim.keymap.set(
      "n",
      "<C-LeftMouse>",
      function()
        local mouse = vim.fn.getmousepos()
        if mouse.winid == 0 or mouse.line == 0 or mouse.column == 0 then
          return
        end

        vim.api.nvim_set_current_win(mouse.winid)
        vim.api.nvim_win_set_cursor(mouse.winid, { mouse.line, mouse.column - 1 })
        vim.lsp.buf.definition()
      end,
      vim.tbl_extend("force", opts, {
        desc = "Go to LSP definition",
      })
    )
  end,
})

-- =========================================================
-- Enable clangd
-- =========================================================

vim.lsp.enable("clangd")
