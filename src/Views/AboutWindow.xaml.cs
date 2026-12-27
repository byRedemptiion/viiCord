using System;
using System.Collections.Generic;
using System.Windows;
using System.Windows.Input;
using ViiCord.Services;

namespace ViiCord.Views;

public partial class AboutWindow : Window
{
    public sealed record HistoryItem(string Version, string Notes);

    private readonly ICommand? _checkUpdate;

    private static readonly string[] Features =
    {
        "Personnalisation des sons Discord",
        "Reste actif près de l'horloge, démarrage avec Windows (option)",
        "Réparation automatique après une mise à jour de Discord",
        "Boost du volume des streams (expérimental)",
        "Messages",
        "Utilisateur qui rejoint / quitte",
        "Appels entrants et sortants",
        "Micro coupé / réactivé (mute, unmute)",
        "Casque coupé / rétabli (deafen, undeafen)",
        "Connexion / déconnexion",
        "Volumes indépendants",
        "Bibliothèque personnelle de sons",
        "Profils (export et import .viicord)",
        "Favoris ★ et mode aléatoire",
        "Overlay Bridge",
        "Sauvegarde vérifiée (SHA-256)",
        "Restauration en un clic",
        "Diagnostic",
        "Mises à jour automatiques",
    };

    private static readonly HistoryItem[] History =
    {
        new(AppInfo.Version, "La protection des oreilles peut être désactivée, selon ton casque."),
        new("2.5.2", "Bouton Boost aligné à gauche du haut-parleur."),
        new("2.5.1", "ViiCord propose de relancer Discord après une mise à jour. Le bouton Boost apparaît aussi dans la fenêtre détachée."),
        new("2.5.0", "Bouton Boost directement dans Discord, à côté du haut-parleur du stream."),
        new("2.4.0", "Protection des oreilles : le boost baisse tout seul quand un stream est déjà fort."),
        new("2.3.0", "Boost du volume des streams jusqu'à 1000 %."),
        new("2.2.3", "Boost des streams : mesure du niveau sonore réel dans le diagnostic."),
        new("2.2.2", "Boost des streams refait : il agit directement sur le son du stream, sans toucher aux voix."),
        new("2.2.1", "Le volume des streams passe dans OUTILS, et se règle aussi par un clic droit sur l'icône près de l'horloge."),
        new("2.2.0", "Nouvelle page Audio : boost du volume des streams (expérimental) et raccourcis vers les réglages de volume de Windows."),
        new("2.1.0", "ViiCord reste actif près de l'horloge (option), démarre avec Windows (option) et se répare tout seul après une mise à jour de Discord."),
        new("2.0.3", "Nouvelle icône propre : logo dans un cadre noir et or en forme d'onde sonore."),
        new("2.0.2", "Bannières mieux détourées : le fond sombre autour du logo disparaît."),
        new("2.0.1", "Nouveau logo et icône. Une bannière ViiCord aux couleurs de chaque ambiance. Premium noir et or passe en premier."),
        new("2.0.0", "Nouveau nom : ViiCord, avec VIIRUS pour mascotte. Dossier des réglages migré vers %APPDATA%\\ViiCord sans rien perdre. Page À propos détaillée."),
        new("1.9.1", "Bouton Aléatoire sur chaque page du carrousel."),
        new("1.9.0", "Interface carrousel : une grande carte, on tourne les catégories. Partage de profils (export / import)."),
        new("1.8.0", "Aléatoire auto : un favori différent à chaque événement."),
        new("1.7.0", "Profil intégré « Voix VIIRUS », sons propres à chaque catégorie, favoris."),
        new("1.6.0", "Voix neuronale, icônes, animations, glisser-déposer, ambiances de couleur."),
    };

    public AboutWindow(System.Windows.Media.ImageSource? mascot, ICommand? checkUpdate = null)
    {
        InitializeComponent();
        _checkUpdate = checkUpdate;
        MascotImage.Source = mascot;
        VersionText.Text = "Version " + AppInfo.Version + " • " + AppInfo.Edition;
        CreatorText.Text = "Créateur : " + AppInfo.Creator;
        FeatureList.ItemsSource = Features;
        HistoryList.ItemsSource = History;
        FooterText.Text = "ViiCord v" + AppInfo.Version + " · " + AppInfo.Creator;
        UpdateButton.Visibility = checkUpdate == null ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnCheckUpdate(object sender, RoutedEventArgs e)
    {
        Close();
        if (_checkUpdate?.CanExecute(null) == true) _checkUpdate.Execute(null);
    }

    private void OnDrag(object sender, MouseButtonEventArgs e)
    {
        if (e.ButtonState != MouseButtonState.Pressed) return;
        for (DependencyObject? node = e.OriginalSource as DependencyObject; node != null;
             node = node is System.Windows.Media.Visual ? System.Windows.Media.VisualTreeHelper.GetParent(node) : LogicalTreeHelper.GetParent(node))
        {
            if (node is System.Windows.Controls.Primitives.ScrollBar) return;     // on ne déplace pas la fenêtre en faisant défiler
        }
        DragMove();
    }
}
